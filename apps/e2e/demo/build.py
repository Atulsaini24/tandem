"""
Edits the demo video from the recordings (see README.md):

  cold open → logo wipe → intro → for each feature: a "main feature" card, then the scene → logo
  wipe → a recap montage on the beat → outro

Scenes play inside floating browser windows with an auto-zoom camera, a drawn cursor, effects at
the key moments, kinetic type, word-pop subtitles and a film finish. The sound is the narration,
licensed music ducked under it, and effects synced to every click, key and transition.

  python demo/build.py <DEMO_OUT> <output.mp4>

Also writes, next to the output: a 720p copy, a WebM, a silent loop for the landing page,
chapters (.chapters.json) and Hindi subtitles (.hi.vtt). The music and sound effects are
licensed files kept outside the repo, in <DEMO_OUT>/music and <DEMO_OUT>/sfx.
DEMO_RANGE=40:60 renders only those seconds, silent: a quick look at a few transitions.
"""
import bisect, json, math, os, pathlib, re, subprocess, sys, wave
import numpy as np
import cv2
from PIL import Image, ImageDraw
from edit import (BG, FF, activity, FPS, H, SCRIPT, SR, VEIL, W, Clip, Encoder, Particles, Pointer, Window, bump, caption_lines, clamp, draw_stage, ease_in,
                  ease_out, finish, from_pil, glitch, glow_pulse, hand_circle, imread, label_pill, load_audio, mix, out_time, over, pieces_for, raw_at,
                  smooth, soft, sparkle_ring, spring, subtitle, tint_edges, wifi_icon, zoom, font)

CARD = 1.88  # a "main feature" card (scenes.mjs renders it this long)
XF = 0.5  # crossfade between two scenes with nothing between them
WIPE = 0.62  # the logo-squares wipe
CARDS = {c["id"]: c for c in SCRIPT["cards"]}
CARD_STYLE = {"collab": dict(out="zoom"), "voice": dict(into="whip"), "call": dict(into="whip"), "offline": dict(riser=True)}

SPEC = [
    dict(id="intro", rec="intro", layout="title", fit=False, lead=1.15, cap=1000),
    dict(id="build", rec="build"),
    dict(id="collab", rec="together", cams=["aditi", "rahul"], layout="split", start="collab", end="offline"),
    dict(id="offline", rec="together", cams=["aditi", "rahul"], layout="split", start="offline", end="end"),
    dict(id="ai", rec="ai", cut=[("writing", 0.0, 0.4)]),  # the app cross-fades the empty canvas into the plan: cut past it, so the plan pops in
    dict(id="voice", rec="voice", fit=False, lead=0.15, cues={"command": "command"}, cap=780),
    dict(id="studio", rec="studio"),
    dict(id="call", rec="call", cams=["aditi", "rahul"], layout="split"),
    dict(id="history", rec="history", cap=800),
    dict(id="phone", rec="phone", layout="phone"),
    dict(id="outro", rec="outro", layout="title", fit=False, lead=1.5, cap=1036),
]
# the recap montage: each feature's best moment (scene, effect or mark to start from, seconds after it)
MONTAGE = [("build", "end", -1.6), ("collab", "focus", 0.1), ("offline", "merged", 0.15), ("ai", "plan", 0.4), ("voice", "voiced", 0.3),
           ("studio", "deck", 0.9), ("call", "connected", 0.9), ("history", "restored", -0.1), ("phone", "end", -1.2)]


def voice_info(out, key):
    return json.loads((out / "voice" / f"{key}.json").read_text(encoding="utf8"))


# ---------- scenes ----------

class Scene:
    def __init__(self, out, spec):
        self.spec, self.id = spec, spec["id"]
        self.layout = spec.get("layout", "full")
        folder = out / "rec" / spec["rec"]
        sess = json.loads((folder / "session.json").read_text())
        self.cams = spec.get("cams", ["main"])
        marks = sess["marks"]
        self.marks = marks
        first = json.loads((folder / self.cams[0] / "frames.json").read_text())["frames"]
        t0 = marks[spec["start"]] if "start" in spec else first[0]["t"]
        t1 = marks[spec.get("end", "end")]
        self.t0, self.t1 = t0, t1
        speeds = []
        for sp in sess["speeds"]:
            a, b = marks[sp["from"]], marks[sp["to"]]
            f = sp["factor"] if "factor" in sp else max(1.0, (b - a) / max(0.01, sp["seconds"]))  # squeeze only speeds up
            speeds.append((a, b, f, f >= 3 and self.still_between(folder, a, b)))
        for mark, d0, d1 in spec.get("cut", []):  # stretches dropped outright (a hard cut)
            a, b = marks[mark] + d0, marks[mark] + d1
            speeds = [sp for sp in speeds if not (a <= sp[0] and sp[1] <= b)] + [(a, b, 0, True)]
        _, raw_len = pieces_for(t0, t1, speeds)
        self.narr = voice_info(out, self.id)
        self.lead = spec.get("lead", 0.35)
        want = self.lead + self.narr["duration"] + 0.75
        g = min(1.6, max(0.75, raw_len / want)) if spec.get("fit", True) else 1.0
        self.pieces, self.length = pieces_for(t0, t1, speeds, g)
        self.dur = max(self.length, want)
        self.said = self.lead + self.narr["duration"]
        self.clips = [Clip(folder / c, self.pieces) for c in self.cams]
        self.fit = g
        print(f"{self.id:8s} dur {self.dur:5.2f}  (raw {raw_len:5.2f}, fit x{g:.2f}, held {max(0, self.dur - self.length):.2f}s)")

        view = sess.get("view", {})
        self.dpr = [view.get(c, {}).get("dpr", 1.0) for c in self.cams]
        inputs = sess.get("input", {})
        self.inputs = [inputs.get(c, []) for c in self.cams]
        self.pointers = []
        if self.layout != "title":
            for c, log, dpr in zip(self.cams, self.inputs, self.dpr):
                self.pointers.append(Pointer(log, dpr, touch=self.layout == "phone", size=37 if dpr > 1.1 and self.layout == "full" else 31))
        # effects, in this scene's output time
        self.fx = []
        for e in sess.get("effects", []):
            if t0 - 0.05 <= e["t"] <= t1 + 0.05 and e.get("cam") in self.cams:
                e = dict(e, ot=out_time(self.pieces, e["t"]), ci=self.cams.index(e["cam"]))
                self.fx.append(e)
        if self.layout == "full":
            self.windows = [Window(1920, 1080, "tandem-sg.onrender.com/b/tech-fest", tilt=(2.0, -3.0))]
        elif self.layout == "split":
            self.windows = [Window(960, 900, "Aditi's laptop", (47, 99, 255), center=(W / 2 - 478, H / 2 + 14), scale=0.93, tilt=(1.5, 6.5), chrome=0.87),
                            Window(960, 900, "Rahul's laptop", (239, 107, 58), center=(W / 2 + 478, H / 2 + 14), scale=0.93, tilt=(1.5, -6.5), chrome=0.87)]
        else:
            self.windows = []
        self.plan_camera()
        if self.id == "ai":
            c, p = self.effect("create"), self.effect("plan")
            if c and p:
                self.particles = Particles(c["rect"], p["rect"], n=80)

    def still_between(self, folder, a, b):
        """True if nothing changes in the middle of [a, b] on any camera, so a jump cut there is invisible."""
        h = min(0.4, (b - a) / 4)
        for c in self.cams:
            frames = json.loads((folder / c / "frames.json").read_text())["frames"]
            ts = [f["t"] for f in frames]
            pic = [cv2.imread(str(folder / c / frames[max(0, bisect.bisect_right(ts, t) - 1)]["file"]), cv2.IMREAD_GRAYSCALE) for t in (a + h, b - h)]
            if float(cv2.absdiff(*pic).mean()) > 3:
                return False
        return True

    def effect(self, name, ci=None):
        return next((e for e in self.fx if e["name"] == name and (ci is None or e["ci"] == ci)), None)

    def time_of(self, name):
        """Output time of an effect or mark."""
        e = self.effect(name)
        if e:
            return e["ot"]
        if name == "end":
            return self.length
        return out_time(self.pieces, self.marks[name])

    def stage_pt(self, ci, x, y):
        return self.windows[ci].to_stage(x * self.dpr[ci], y * self.dpr[ci])

    # --- the camera ---
    def plan_camera(self):
        n = int((self.dur + 2) * FPS)
        tz, tx, ty = np.ones(n), np.full(n, W / 2), np.full(n, H / 2)
        busy = np.zeros(n, bool)  # frames the click and effect camera owns
        self.zooms = []  # times the camera pushes in (for a whoosh)
        fill = 1 / 0.86

        def span(a, b):
            return range(max(0, int(a * FPS)), min(n, int(b * FPS) + 1))

        if self.layout == "full" and self.spec.get("camera", True):
            ptr = self.pointers[0]
            ev = []
            for e in self.inputs[0]:
                if e["k"] not in ("down", "key") or not self.t0 <= e["t"] <= self.t1:
                    continue
                o = out_time(self.pieces, e["t"])
                if raw_at(self.pieces, o) is None:
                    continue
                p = ptr.pos(e["t"]) if e["k"] == "key" else (e["x"] * self.dpr[0], e["y"] * self.dpr[0])
                if p:
                    ev.append((o, *self.windows[0].to_stage(*p)))
            ev.sort()
            groups = []
            for e in ev:
                if groups and e[0] - groups[-1][-1][0] <= 1.4:
                    groups[-1].append(e)
                else:
                    groups.append([e])
            wins = []
            for g in groups:
                a, b = g[0][0] - 0.45, g[-1][0] + 0.85
                xs, ys = [e[1] for e in g], [e[2] for e in g]
                spread = max(max(xs) - min(xs), (max(ys) - min(ys)) * 1.6)
                if wins and a - wins[-1][1] < 0.9:
                    wins[-1] = (wins[-1][0], b, wins[-1][2] + xs, wins[-1][3] + ys)
                else:
                    wins.append((a, b, xs, ys))
            for a, b, xs, ys in wins:
                spread = max(max(xs) - min(xs), (max(ys) - min(ys)) * 1.6)
                zc = clamp(W / (spread + 760), 1.12, 1.42)
                mx, my = float(np.median(xs)), float(np.median(ys))
                self.zooms.append(a)
                for i in span(a, b):
                    raw = raw_at(self.pieces, i / FPS)
                    p = ptr.pos(raw) if raw else None
                    px, py = self.windows[0].to_stage(*p) if p else (mx, my)
                    tz[i], tx[i], ty[i] = zc, 0.62 * mx + 0.38 * px, 0.62 * my + 0.38 * py
                    busy[i] = True
        for e in self.fx:
            if e["name"] in ("focus", "voiced", "restored") and "rect" in e and self.windows:
                r = e["rect"]
                cx, cy = self.stage_pt(e["ci"], r["x"] + r["width"] / 2, r["y"] + r["height"] / 2)
                win = self.windows[e["ci"]]
                rw, rh = r["width"] * self.dpr[e["ci"]] * win.scale, r["height"] * self.dpr[e["ci"]] * win.scale
                zc = e.get("z") or clamp(min(W / (rw + 700), H / (rh + 420)), 1.1, 1.45)
                hold = e.get("hold", 1.7)
                self.zooms.append(e["ot"] - 0.15)
                for i in span(e["ot"] - 0.15, e["ot"] + hold):
                    tz[i], tx[i], ty[i] = zc, cx, cy
                    busy[i] = True
            if e["name"] == "plan":
                for i in span(e["ot"] - 0.1, e["ot"] + 1.8):
                    tz[i], tx[i], ty[i] = 1.0, W / 2, H / 2
                    busy[i] = True
        on = [e["ot"] for e in self.fx if e["name"] == "pagezoom" and e.get("on")]
        off = [e["ot"] for e in self.fx if e["name"] == "pagezoom" and not e.get("on")]
        for a in on:
            b = min([o for o in off if o > a], default=self.dur + 2)
            for i in span(a - 0.2, b):
                busy[i] = True
                tz[i], tx[i], ty[i] = fill, self.windows[0].center[0] if self.windows else W / 2, self.windows[0].center[1] if self.windows else H / 2
        if self.windows and self.spec.get("camera", True):
            self.follow_activity(n, tz, tx, ty, busy)
            tz *= 1 + 0.045 * np.linspace(0, 1, n)  # a slow push all the way through, so the picture never sits dead still
        if self.layout == "phone":
            tz[:] = np.linspace(1.0, 1.06, n)
        # keep the view on the stage
        for i in range(n):
            hw, hh = W / (2 * tz[i]), H / (2 * tz[i])
            tx[i], ty[i] = clamp(tx[i], hw, W - hw), clamp(ty[i], hh, H - hh)
        self.cz, self.cx, self.cy = spring(tz, 5.0), spring(tx, 4.2), spring(ty, 4.2)

    def follow_activity(self, n, tz, tx, ty, busy):
        """Between clicks, frame whatever is changing on screen (a transcript filling in, notes
        arriving), and drift back out when nothing has changed for a while."""
        cap = 1.3 if self.layout == "full" else 1.12
        acts = [activity(c.folder) for c in self.clips]
        az, ax, ay = np.ones(n), np.full(n, W / 2), np.full(n, H / 2)
        last, seen = (1.0, W / 2, H / 2), -9.0
        for i in range(n):
            o = i / FPS
            raw = raw_at(self.pieces, min(o, self.length))
            x0 = y0 = 1e9
            x1 = y1 = -1e9
            if raw is not None:
                for ci, a in enumerate(acts):
                    lo, hi = bisect.bisect_left(a["t"], raw - 0.25), bisect.bisect_right(a["t"], raw + 0.6)
                    for b in a["box"][lo:hi]:
                        if b:
                            p0, p1 = self.windows[ci].to_stage(b[0], b[1]), self.windows[ci].to_stage(b[2], b[3])
                            x0, y0, x1, y1 = min(x0, p0[0]), min(y0, p0[1]), max(x1, p1[0]), max(y1, p1[1])
            if x1 > x0:
                bw, bh = x1 - x0, y1 - y0
                if bw * bh < 0.3 * W * H:
                    last = (clamp(min(W / (bw + 700), H / (bh + 420)), 1.0, cap), (x0 + x1) / 2, (y0 + y1) / 2)
                else:
                    last = (1.0, W / 2, H / 2)
                seen = o
            az[i], ax[i], ay[i] = last if o - seen < 2.0 else (1.0, W / 2, H / 2)
        box = np.ones(19) / 19
        for arr, tgt in ((az, tz), (ax, tx), (ay, ty)):
            sm = np.convolve(np.pad(arr, 9, mode="edge"), box, mode="valid")
            tgt[~busy] = sm[~busy]

    def cam(self, local):
        f = clamp(local * FPS, 0, len(self.cz) - 1.001)
        i, k = int(f), f - int(f)
        return tuple(float(a[i] + (a[i + 1] - a[i]) * k) for a in (self.cz, self.cx, self.cy))

    # --- one frame ---
    def contents(self, local):
        lt = max(0.0, local)
        raw = raw_at(self.pieces, lt)
        out = []
        for ci, clip in enumerate(self.clips):
            img = clip.image(clip.sample(lt))
            img = img[..., :3].copy() if img.shape[2] == 4 else img.copy()
            img = self.draw_fx(ci, img, local)
            if self.pointers:
                self.pointers[ci].draw(img, raw)
            out.append(img)
        return out

    def frame(self, local, cam_fn=None, extra=1.0):
        contents = self.contents(local)
        if self.layout == "title":
            img = contents[0]
            img = img if img.shape[:2] == (H, W) else cv2.resize(img, (W, H), interpolation=cv2.INTER_AREA)
            return zoom(img, (1 + 0.035 * clamp(local / self.dur)) * extra)
        if self.layout == "phone":
            return zoom(phone_frame(contents[0]), self.cam(local)[0] * extra)
        cam = cam_fn or self.cam

        def c(u):
            z, x, y = cam(u)
            return z * extra, x, y

        c0 = c(local)
        a, b = c(local - 0.5 / FPS), c(local + 0.5 / FPS)
        speed = abs(b[0] - a[0]) / c0[0] * W / 2 + math.hypot(b[1] - a[1], b[2] - a[2]) * c0[0]
        settle = clamp((c0[0] - 1) / (1 / 0.86 - 1))
        t = local + hash(self.id) % 17
        img = draw_stage(self.windows, contents, t, c0, settle, sharp=speed <= 5)
        if speed > 5:
            # motion blur: the one frame smeared along the camera's path over the shutter (many
            # cheap warped copies, so even the fast dive into a note blurs smoothly, without steps)
            n = min(32, 4 + int(speed / 3))
            acc = np.zeros((H, W, 3), np.float32)
            for k in range(n):
                zu, xu, yu = c(local + (k / (n - 1) - 0.5) * 0.6 / FPS)
                r = zu / c0[0]
                m = np.float32([[r, 0, W / 2 * (1 - r) + (c0[1] - xu) * zu], [0, r, H / 2 * (1 - r) + (c0[2] - yu) * zu]])
                acc += cv2.warpAffine(img, m, (W, H), flags=cv2.INTER_LINEAR, borderMode=cv2.BORDER_REPLICATE)
            img = (acc / n).astype(np.uint8)
        return self.draw_stage_fx(img, local, c0, settle, t)

    # --- effects on a window's content (its own pixels) ---
    def draw_fx(self, ci, img, local):
        d = self.dpr[ci]
        for e in self.fx:
            if e["ci"] != ci:
                continue
            te = local - e["ot"]
            name = e["name"]
            if name == "offline":
                if 0 <= te < 0.35:
                    img = glitch(img, te, strength=1 - te / 0.35)
                img = tint_edges(img, (239, 68, 68), 0.5 * bump(te / 0.8))
                if 0 <= te < 1.75:
                    s = (0.55 + 0.53 * ease_out(te / 0.22)) if te < 0.22 else 1.08 - 0.08 * smooth((te - 0.22) / 0.15)
                    cx, cy = img.shape[1] / 2, img.shape[0] * 0.45
                    if te > 1.35:  # fly into the status pill
                        k = smooth((te - 1.35) / 0.4)
                        r = e["rect"]
                        cx += ((r["x"] + r["width"] / 2) * d - cx) * k
                        cy += ((r["y"] + r["height"] / 2) * d - cy) * k
                        s *= 1 - 0.8 * k
                    icon = wifi_icon(max(8, int(240 * s)), off=True)
                    over(img, icon, cx - icon.shape[1] / 2, cy - icon.shape[0] / 2, 1 - smooth((te - 1.55) / 0.2))
            elif name == "online":
                if 0 <= te < 1.0:
                    r = e["rect"]
                    icon = wifi_icon(int(120 * (0.7 + 0.3 * ease_out(te / 0.25))), off=False)
                    over(img, icon, (r["x"] + r["width"] / 2) * d - icon.shape[1] / 2, (r["y"] + r["height"]) * d + 10, 1 - smooth((te - 0.7) / 0.3))
            elif name == "merged":
                glow_pulse(img, e["rect"], te, d, (120, 230, 160), 1.1)
                sparkle_ring(img, e["rect"], te - 0.05, d, seed=ci + 7)
            elif name == "create" and getattr(self, "particles", None):
                self.particles.draw(img, te, d)
            elif name == "plan":
                sparkle_ring(img, e["rect"], te, d, seed=4)
                if 0 <= te < 2.6:
                    secs = e.get("seconds", 3.0)
                    shown = secs * ease_out(te / 0.8)
                    pill = label_pill(f"Built in {shown:.1f}s", int(30 * d))
                    r = e["rect"]
                    over(img, pill, (r["x"] + r["width"]) * d - pill.shape[1] + 20, r["y"] * d - pill.shape[0] - 4, smooth(te / 0.2) * (1 - smooth((te - 2.3) / 0.3)))
            elif name == "voiced":
                glow_pulse(img, e["rect"], te, d)
                sparkle_ring(img, e["rect"], te, d, seed=9)
                if 0 <= te < 2.6:
                    hand_circle(img, e["rect"], te - 0.25, d)
                    if te > 0.6:
                        pill = label_pill("3 notes from 1 sentence", int(26 * d), grad=False)
                        r = e["rect"]
                        over(img, pill, (r["x"] + r["width"] / 2) * d - pill.shape[1] / 2, (r["y"] + r["height"]) * d + 40 * d, smooth((te - 0.6) / 0.25) * (1 - smooth((te - 2.3) / 0.3)))
            elif name == "restore":
                glow_pulse(img, e["rect"], te, d, (255, 190, 120), 0.7, 6)
            elif name == "restored":
                sparkle_ring(img, e["rect"], te, d, seed=12)
        return img

    # --- effects across the stage (between the two laptops) ---
    def draw_stage_fx(self, img, local, cam, settle, t):
        if self.layout != "split":
            return img
        ma, mr = self.effect("merged", 0), self.effect("online", 1)
        if not ma or not mr:
            return img
        te = local - (ma["ot"] - 0.7)
        if not 0 <= te <= 1.2:
            return img
        # a glowing data beam from Rahul's laptop back to Aditi's as he reconnects
        p0 = self.screen_pt(1, mr["rect"], t, cam, settle)
        p1 = self.screen_pt(0, ma["rect"], t, cam, settle)
        mid = ((p0[0] + p1[0]) / 2, min(p0[1], p1[1]) - 160)
        pts = []
        for i in range(41):
            u = i / 40
            pts.append(((1 - u) ** 2 * p0[0] + 2 * (1 - u) * u * mid[0] + u * u * p1[0], (1 - u) ** 2 * p0[1] + 2 * (1 - u) * u * mid[1] + u * u * p1[1]))
        head = ease_out(te / 0.7)
        tail = smooth((te - 0.45) / 0.6)
        seg = [p for i, p in enumerate(pts) if tail * 40 <= i <= head * 40]
        if len(seg) < 2:
            return img
        layer = np.zeros_like(img)
        cv2.polylines(layer, [np.int32(seg)], False, (120, 200, 255), 5, cv2.LINE_AA)
        hx, hy = seg[-1]
        cv2.circle(layer, (int(hx), int(hy)), 9, (230, 245, 255), -1, cv2.LINE_AA)
        glow = cv2.GaussianBlur(layer, (0, 0), 10)
        return cv2.add(img, cv2.add(layer, cv2.add(glow, glow)))

    def screen_pt(self, ci, rect, t, cam, settle):
        win = self.windows[ci]
        q = win.quad(t, cam, settle)
        src = np.float32([[0, 0], [win.w, 0], [win.w, win.h], [0, win.h]])
        hm = cv2.getPerspectiveTransform(src, q)
        d = self.dpr[ci]
        p = np.float32([[[(rect["x"] + rect["width"] / 2) * d, (rect["y"] + rect["height"] / 2) * d + win.tb]]])
        x, y = cv2.perspectiveTransform(p, hm)[0][0]
        return float(x), float(y)


def phone_layer():
    """Phone body with a transparent screen, and the caption beside it."""
    body = Image.new("RGBA", (W, H), (0, 0, 0, 0))
    d = ImageDraw.Draw(body)
    sx, sy, sw, sh = 430, 92, 418, 904
    d.rounded_rectangle([sx - 18, sy - 18, sx + sw + 18, sy + sh + 18], radius=70, fill=(22, 24, 30, 255), outline=(90, 94, 110, 255), width=3)
    mask = Image.new("L", (W, H), 0)
    ImageDraw.Draw(mask).rounded_rectangle([sx, sy, sx + sw, sy + sh], radius=52, fill=255)
    body.putalpha(Image.fromarray(np.minimum(np.array(body.getchannel("A")), 255 - np.array(mask))))
    d = ImageDraw.Draw(body)
    d.rounded_rectangle([sx + sw / 2 - 60, sy + 14, sx + sw / 2 + 60, sy + 44], radius=15, fill=(12, 12, 14, 255))
    d.text((1010, 470), "On your phone, too.", font=font("segoeuib.ttf", 76), fill=(255, 255, 255), anchor="lm")
    d.text((1014, 560), "The same live board, made for touch.", font=font("segoeui.ttf", 34), fill=(200, 205, 222), anchor="lm")
    d.text((1014, 612), "Install it like an app: no store needed.", font=font("segoeui.ttf", 34), fill=(200, 205, 222), anchor="lm")
    return from_pil(body), (sx, sy, sw, sh)


PHONE, PHONE_SCREEN = phone_layer()


def phone_frame(screen):
    im = BG.copy()
    sx, sy, sw, sh = PHONE_SCREEN
    im[sy:sy + sh, sx:sx + sw] = cv2.resize(screen, (sw, sh), interpolation=cv2.INTER_AREA)
    return over(im, PHONE)


# ---------- the music's beat ----------

def beat_grid(stereo):
    """Beat period (the strongest self-similarity once the track gets going) and its phase."""
    mono = stereo[: 120 * SR].mean(axis=1)
    hop = 240
    rate = SR / hop
    e = np.add.reduceat(mono ** 2, np.arange(0, len(mono) - hop, hop))
    on = np.maximum(0, np.diff(np.log(e + 1e-7)))
    body = on[int(20 * rate):] - on[int(20 * rate):].mean()
    ac = np.correlate(body, body, "full")[len(body) - 1:]
    lags = np.arange(len(ac)) / rate
    pick = (lags > 0.42) & (lags < 0.80)
    period = float(lags[pick][np.argmax(ac[pick])])
    phases = np.arange(0, period, 0.005)
    scores = [on[(np.arange(p, len(on) / rate - 0.1, period) * rate).astype(int)].mean() for p in phases]
    return period, float(phases[int(np.argmax(scores))])


# ---------- the film ----------

class Film:
    def __init__(self, out):
        self.out = out
        self.music = load_audio(out / SCRIPT["music"]["file"], 2)
        self.beat, self.phase = beat_grid(self.music)
        print(f"music: beat {self.beat:.4f}s ({60 / self.beat:.1f} bpm), phase {self.phase:.2f}s")
        self.scenes = {s["id"]: Scene(out, s) for s in SPEC}
        self.hook = voice_info(out, "hook")
        self.cards, self.kinetic, self.leaks, self.sfx, self.cues, self.captions, self.chapters, self.hindi = [], [], [], [], [], [], [], []
        self.layout()

    def on_beat(self, t, earliest):
        k = round((t - self.music_at - self.phase) / self.beat)
        b = self.music_at + self.phase + k * self.beat
        while b < earliest:
            b += self.beat
        return b

    def card_clip(self, key):
        folder = self.out / "rec" / key / "main"
        frames = json.loads((folder / "frames.json").read_text())["frames"]
        return Clip(folder, pieces_for(frames[0]["t"], frames[-1]["t"], [])[0])

    def layout(self):
        S = self.scenes
        # cold open: the AI building a board, then the offline merge, under the hook line
        lead = 0.3
        hook_len = lead + self.hook["duration"] + 0.35
        words = self.hook["words"]
        cut = lead + next(w["start"] for w in words if w["text"].lower().startswith("and")) - 0.08
        self.cold = dict(start=0.0, dur=hook_len, cut=cut,
                         a=(S["ai"], S["ai"].time_of("create") - 0.35), b=(S["offline"], S["offline"].time_of("merged") - 1.25))
        self.cues.append(("hook", lead))
        self.add_kinetic("hook", lead, dim=0.3)
        self.sfx.append((cut, "slam", 0.28))
        self.leaks.append(cut)
        intro = S["intro"]
        intro.start = hook_len
        self.music_at = intro.start
        self.wipes = [dict(start=intro.start - WIPE / 2, prev=("cold", None), next=intro)]
        self.sfx += [(intro.start - WIPE / 2, "whoosh", 0.45), (intro.start + 0.45, "logo_hit", 0.5)]
        self.chapters.append(("Intro", 0.0))
        t = intro.start + intro.dur
        self.place(intro)
        prev = intro
        for sid in ["build", "collab", "offline", "ai", "voice", "studio", "call", "history", "phone"]:
            sc = S[sid]
            said = prev.start + prev.said + 0.3
            c0 = self.on_beat(min(t, prev.start + prev.length + 0.2), said)
            prev.dur = max(prev.dur, c0 - prev.start)
            style = CARD_STYLE.get(sid, {})
            card = dict(id=sid, start=c0, prev=prev, next=sc, clip=self.card_clip(f"card-{sid}"), **style)
            self.cards.append(card)
            self.chapters.append((CARDS[sid]["title"], c0))
            self.sfx.append((c0, "whoosh", 0.4))
            self.leaks.append(c0 + 0.05)
            if style.get("riser"):
                self.sfx.append((c0 - 2.3, "riser", 0.32))
            if style.get("into") == "whip":
                self.sfx.append((c0 + CARD - 0.42, "whoosh", 0.32))
            sc.start = c0 + CARD
            self.place(sc)
            t = sc.start + sc.dur
            prev = sc
        # recap montage, on the beat, then the outro
        phone = S["phone"]
        m0 = self.on_beat(min(t, phone.start + phone.length + 0.2), phone.start + phone.said + 0.3)
        phone.dur = max(phone.dur, m0 - phone.start)
        self.montage = dict(start=m0, shot=self.beat, shots=[(S[s], S[s].time_of(k) + d) for s, k, d in MONTAGE])
        self.montage["dur"] = self.beat * len(MONTAGE)
        self.wipes.append(dict(start=m0 - WIPE / 2, prev=phone, next=("montage", None)))
        self.sfx.append((m0 - WIPE / 2, "whoosh", 0.45))
        for i in range(len(MONTAGE)):
            self.sfx.append((m0 + i * self.beat, "whoosh_soft", 0.2))
        self.chapters.append(("Recap", m0))
        outro = S["outro"]
        outro.start = m0 + self.montage["dur"]
        self.sfx.append((outro.start, "logo_hit", 0.55))
        self.leaks.append(outro.start)
        self.place(outro)
        self.total = outro.start + outro.dur
        print(f"total {self.total:.1f}s")

    def place(self, sc):
        """Narration, subtitles, kinetic type and sounds of a scene now that it has a start."""
        self.cues.append((sc.id, sc.start + sc.lead))
        self.captions.append((sc, caption_lines(sc.narr, sc.start + sc.lead)))
        self.hindi_cues(sc.id, sc.narr, sc.start + sc.lead)
        for mark, key in sc.spec.get("cues", {}).items():
            at = sc.start + out_time(sc.pieces, sc.marks[mark])
            self.cues.append((key, at))
            self.hindi_cues(key, voice_info(self.out, key), at)
        if sc.id in {k["scene"] for k in SCRIPT["kinetic"]}:
            self.add_kinetic(sc.id, sc.start + sc.lead)
        for a in sc.zooms:
            if 0 < a < sc.length:
                self.sfx.append((sc.start + a, "whoosh_soft", 0.08))
        for ci, log in enumerate(sc.inputs):
            for e in log:
                if not sc.t0 <= e["t"] <= sc.t1:
                    continue
                o = out_time(sc.pieces, e["t"])
                if raw_at(sc.pieces, o) is None or o > sc.dur:
                    continue
                if e["k"] == "down":
                    self.sfx.append((sc.start + o, "click", 0.2))
                elif e["k"] == "key":
                    self.sfx.append((sc.start + o, "pop" if e["key"] == "Enter" else "key", 0.28 if e["key"] == "Enter" else 0.14))
        sounds = {"offline": ("glitch", 0.42), "online": ("pop2", 0.3), "merged": ("success", 0.38), "create": ("sparkle", 0.33), "plan": ("pop2", 0.25),
                  "voiced": ("sparkle", 0.25), "restore": ("whoosh_soft", 0.2), "restored": ("success", 0.28)}
        seen = set()
        for e in sc.fx:
            if e["name"] in sounds and (e["name"], round(e["ot"], 1)) not in seen:
                seen.add((e["name"], round(e["ot"], 1)))
                self.sfx.append((sc.start + e["ot"], *sounds[e["name"]]))

    def add_kinetic(self, sid, narr_at, dim=0.5):
        folder = self.out / "rec" / f"kin-{sid}"
        meta = json.loads((folder / "session.json").read_text())
        clip = self.card_clip(f"kin-{sid}")
        k0 = narr_at + meta["offset"]
        dur = meta["marks"]["end"] - meta["marks"]["start"]
        spec = next(k for k in SCRIPT["kinetic"] if k["scene"] == sid)
        self.kinetic.append(dict(start=k0, dur=dur, clip=clip, style=meta["style"], dim=dim))
        words = voice_info(self.out, sid)["words"]
        bare = lambda w: re.sub(r"[^a-z0-9']", "", w.lower())  # noqa: E731
        frm = 0
        for ln in spec["lines"]:
            i = next(j for j, w in enumerate(words) if j >= frm and bare(w["text"]) == ln["at"])
            frm = i + 1
            self.sfx.append((narr_at + words[i]["start"] + 0.06, "slam", 0.26))

    def hindi_cues(self, key, info, offset):
        spec = next((s for s in SCRIPT["scenes"] if s["id"] == key), None) or (SCRIPT["command"] if key == "command" else None)
        if not spec or "hi" not in spec:
            return
        tokens = info["text"].split()
        words = info["words"]
        sentences = re.split(r"(?<=[.?!])\s+(?=[A-Z])", info["text"].strip())
        his = spec["hi"]
        if len(sentences) != len(his):
            his = [" ".join(his)]
            sentences = [info["text"]]
        i = 0
        for en, hi in zip(sentences, his):
            n = len(en.split())
            ws = words[i:i + n] if len(tokens) == len(words) else words
            if ws:
                self.hindi.append((offset + ws[0]["start"], offset + ws[-1]["end"] + 0.35, hi))
            i += n

    # --- drawing ---
    def scene_items(self):
        return [s for s in self.scenes.values()]

    def at(self, now):
        """The picture at `now`, before captions and finish. Returns (image, scene whose captions show)."""
        for w in self.wipes:
            if w["start"] <= now < w["start"] + WIPE:
                return self.wipe_frame(w, now), None
        for c in self.cards:
            if c["start"] <= now < c["start"] + CARD:
                return self.card_frame(c, now - c["start"]), None
        m = self.montage
        if m["start"] <= now < m["start"] + m["dur"]:
            return self.montage_frame(now - m["start"]), None
        if now < self.cold["dur"]:
            return self.cold_frame(now), None
        live = [s for s in self.scenes.values() if s.start <= now < s.start + s.dur]
        if len(live) >= 2:
            a, b = live[-2:]
            k = smooth((now - b.start) / XF)
            return mix(a.frame(now - a.start), b.frame(now - b.start), k), (b if k > 0.5 else a)
        if live:
            return live[0].frame(now - live[0].start), live[0]
        last = self.scenes["outro"]
        return last.frame(now - last.start), None

    def cold_frame(self, now):
        c = self.cold
        if now < c["cut"]:
            sc, l0 = c["a"]
            img = sc.frame(l0 + now, extra=1.08)
        else:
            sc, l0 = c["b"]
            img = sc.frame(l0 + now - c["cut"], extra=1.05)
            f = (now - c["cut"]) * FPS
            if f < 3:
                img = mix(img, np.full_like(img, 255), 0.45 * (1 - f / 3))
        return img

    def montage_frame(self, local):
        m = self.montage
        i = min(len(m["shots"]) - 1, int(local / m["shot"]))
        u = local - i * m["shot"]
        sc, l0 = m["shots"][i]
        img = sc.frame(clamp(l0 + u, 0, sc.dur), extra=1.0)
        img = zoom(img, 1.12 - 0.07 * ease_out(u / m["shot"]))
        label = self.card_clip(f"label-{i + 1}")
        lab = label.image(label.sample(clamp(u, 0, 0.49)))
        img = mix(img, np.zeros_like(img), 0.18)
        over(img, lab)
        f = u * FPS
        if f < 2.5:
            img = mix(img, np.full_like(img, 255), 0.4 * (1 - f / 2.5))
        return img

    def wipe_frame(self, w, now):
        """Two brand squares (blue, then orange) spin in to cover the picture, then open onto the next."""
        k = (now - w["start"]) / WIPE
        diag = math.hypot(W, H)

        def pic(which, t):
            kind, sc = which if isinstance(which, tuple) else ("scene", which)
            if kind == "cold":
                return self.cold_frame(min(t, self.cold["dur"] - 1e-3))
            if kind == "montage":
                return self.montage_frame(max(0.0, t - self.montage["start"]))
            return sc.frame(clamp(t - sc.start, 0, sc.dur))

        def square(img, size, angle, color):
            if size <= 1:
                return img
            r = size / 2
            pts = []
            for i in range(4):
                a = math.radians(angle + 45 + 90 * i)
                pts.append((W / 2 + r * math.sqrt(2) * math.cos(a), H / 2 + r * math.sqrt(2) * math.sin(a)))
            cv2.fillPoly(img, [np.int32(pts)], color, cv2.LINE_AA)
            return img

        if k < 0.5:
            img = pic(w["prev"], now).copy()
            square(img, ease_in(k / 0.5) * diag * 1.05, 45 - 45 * k / 0.5, (47, 99, 255))
            square(img, ease_in((k - 0.1) / 0.4) * diag * 1.05, 30 - 30 * k / 0.5, (239, 107, 58))
            return img
        nxt = pic(w["next"], now)
        img = np.empty_like(nxt)
        img[:] = (239, 107, 58)
        hole = ease_out((k - 0.5) / 0.5) * diag * 1.05
        mask = np.zeros((H, W), np.uint8)
        square(mask, hole, -20 * (1 - (k - 0.5) / 0.5), 255)
        a = mask.astype(np.float32) / 255
        img = cv2.blendLinear(nxt, img, a, 1 - a)
        rim = np.zeros((H, W), np.uint8)
        square(rim, hole + 26, -20 * (1 - (k - 0.5) / 0.5), 255)
        ring = (rim.astype(np.float32) - mask.astype(np.float32)).clip(0, 255) / 255
        blue = np.empty_like(img)
        blue[:] = (47, 99, 255)
        return cv2.blendLinear(blue, img, ring, 1 - ring)

    def card_frame(self, card, local):
        """The outgoing scene sinks into a blurred veil (or the camera dives into a note), the card
        plays on top, then the next scene comes into focus (or whips in from the side)."""
        prev, nxt = card["prev"], card["next"]
        a = smooth(local / 0.55)
        b = smooth((local - 1.45) / (CARD - 1.45))
        swap = smooth((local - 0.78) / 0.3)
        pl = card["start"] - prev.start + local
        layers = []
        if swap < 1:
            if card.get("out") == "zoom" and prev.effect("exit"):
                ex = prev.effect("exit")
                r = ex["rect"]
                tx, ty = prev.stage_pt(0, r["x"] + r["width"] / 2, r["y"] + r["height"] / 2)
                base = prev.cam(card["start"] - prev.start)

                def dive(u, base=base, tx=tx, ty=ty, t0=card["start"] - prev.start):
                    e = ease_in((u - t0) / 0.55)
                    return (base[0] + (5.5 - base[0]) * e, base[1] + (tx - base[1]) * smooth((u - t0) / 0.35), base[2] + (ty - base[2]) * smooth((u - t0) / 0.35))

                p = prev.frame(pl, cam_fn=dive)
                col = np.empty_like(p)
                col[:] = tuple(int(ex.get("color", "#ffd166")[i:i + 2], 16) for i in (1, 3, 5))
                p = mix(p, col, smooth((local - 0.32) / 0.2))
                p = mix(p, VEIL, smooth((local - 0.5) / 0.3))
                layers.append((p, 1 - swap))
            else:
                p = prev.frame(pl) if prev.layout != "title" else prev.frame(min(pl, prev.dur))
                layers.append((soft(zoom(p, 1 + 0.10 * smooth(local / 1.1)), 26 * a), 1 - swap))
        if swap > 0:
            if "next_im" not in card:
                card["next_im"] = nxt.frame(0).copy()
            if card.get("into") == "whip":
                layers.append((VEIL, swap))
            else:
                z = 1.08 - 0.08 * ease_out((local - 0.9) / (CARD - 0.9))
                layers.append((soft(zoom(card["next_im"], z), 26 * (1 - b)), swap))
        im = layers[0][0] if len(layers) == 1 else mix(layers[0][0], layers[1][0], swap)
        veil = 0.82 * a * (1 - b) if card.get("out") != "zoom" else 0.82 * (1 - b) * smooth((local - 0.45) / 0.2)
        if card.get("into") == "whip" and local > 1.4:
            # the next scene slams in from the right, motion-blurred
            k = ease_out((local - 1.4) / (CARD - 1.4))
            nx = card["next_im"]
            shift = int(W * (1 - k))
            sl = np.zeros_like(nx)
            if shift < W:
                sl[:, shift:] = nx[:, : W - shift]
            speed = (1 - k) * 160
            if speed > 2:
                sl = cv2.blur(sl, (int(speed) | 1, 1))
            mask = np.zeros((H, W), np.float32)
            mask[:, shift:] = 1
            im = cv2.blendLinear(sl, mix(im, VEIL, veil), mask, 1 - mask)
            veil = 0
        if veil > 0:
            im = mix(im, VEIL, veil)
        clip = card["clip"]
        ol = local - (0.25 if card.get("out") == "zoom" else 0)
        im = im.copy()
        if ol >= 0:
            over(im, clip.image(clip.sample(clamp(ol, 0, CARD - 1e-3))))
        return im

    def kinetic_at(self, img, now):
        for k in self.kinetic:
            u = now - k["start"]
            if 0 <= u < k["dur"]:
                a = smooth(u / 0.25) * (1 - smooth((u - (k["dur"] - 0.35)) / 0.35))
                if k["style"] == "center":
                    img = mix(img, mix(soft(img, 14), VEIL, 0.5), a * k["dim"] * 1.4)
                else:
                    over(img, LOWER_BAND, 0, H - LOWER_BAND.shape[0], a)
                over(img, k["clip"].image(k["clip"].sample(clamp(u, 0, k["dur"] - 1e-3))))
                return img, True
        return img, False

    def compose(self, now):
        """The finished frame at `now`."""
        img, sc = self.at(now)
        img, kin = self.kinetic_at(img, now)
        if sc is not None and not kin:
            for s, lines in self.captions:
                if s is sc:
                    for line in lines:
                        if line[0]["at"] - 0.12 <= now < line[-1]["till"]:
                            subtitle(img, line, now, sc.spec.get("cap") or {"split": 1030, "phone": 1030}.get(sc.layout, 940))
                            break
        leak = max([bump((now - t) / 0.8) for t in self.leaks if 0 <= now - t <= 0.8] or [0])
        return finish(img, now, leak)

    def render(self, dest, part=None):
        enc = Encoder(dest)
        n = int(self.total * FPS)
        for i in range(*(part or (0, n))):
            enc.write(self.compose(i / FPS))
            if i % 300 == 0:
                print(f"  frame {i}/{n}", flush=True)
        enc.close()

    # --- sound ---
    def mix_audio(self, dest_wav):
        N = int((self.total + 0.5) * SR)
        voice = np.zeros(N, np.float32)
        for key, at in self.cues:
            clip = load_audio(self.out / "voice" / f"{key}.mp3")
            s = int(at * SR)
            e = min(N, s + len(clip))
            voice[s:e] += clip[: e - s] * (0.9 if key == "command" else 1.0)
        spoken = np.abs(voice) > 0.003
        voice *= 0.125 / max(1e-4, float(np.sqrt(np.mean(voice[spoken] ** 2))))

        # music: an energetic slice under the cold open, then the track from its start at the intro
        bed = np.zeros((N, 2), np.float32)
        hook_n = int(self.music_at * SR)
        seg = self.music[int(28.0 * SR): int(28.0 * SR) + hook_n].copy()
        fade = np.clip(np.arange(len(seg)) / (0.15 * SR), 0, 1) * np.clip((len(seg) - np.arange(len(seg))) / (0.35 * SR), 0, 1)
        bed[: len(seg)] = seg * fade[:, None] * 0.8
        m = self.music[: N - hook_n]
        bed[hook_n: hook_n + len(m)] += m
        bed *= 0.07 / max(1e-4, float(np.sqrt(np.mean(bed[: int(self.total * SR)] ** 2))))
        tt = np.arange(N) / SR
        bed *= (np.clip((self.total - 0.3 - tt) / 3.5, 0, 1) ** 1.5)[:, None]

        # sound effects
        fx = np.zeros(N, np.float32)
        lib = {}
        for name in ("click", "key", "pop", "pop2", "whoosh", "whoosh_soft", "riser", "logo_hit", "slam", "glitch", "sparkle", "success"):
            if name == "key":
                continue
            a = load_audio(self.out / "sfx" / f"{name}.mp3")
            lib[name] = a / max(1e-4, float(np.abs(a).max())) * 0.9
        typing = load_audio(self.out / "sfx" / "typing.mp3")
        env = np.convolve(np.abs(typing), np.ones(200) / 200, mode="same")
        peaks = [i for i in range(400, len(env) - 6000, 120) if env[i] == env[i - 400:i + 400].max() and env[i] > env.max() * 0.25]
        rng = np.random.default_rng(5)
        riser = lib["riser"]
        lib["riser"] = riser[-int(2.4 * SR):] if len(riser) > 2.4 * SR else riser
        for at, name, vol in sorted(self.sfx):
            if name == "key":
                p = peaks[rng.integers(len(peaks))] if peaks else 0
                g = typing[max(0, p - 150): p + int(0.09 * SR)].copy()
                g *= np.clip(np.arange(len(g)) / 60, 0, 1) * np.clip((len(g) - np.arange(len(g))) / 600, 0, 1)
                g = g / max(1e-4, float(np.abs(g).max())) * 0.9
            else:
                g = lib[name]
            s = int(at * SR)
            if s < 0 or s >= N:
                continue
            e = min(N, s + len(g))
            fx[s:e] += g[: e - s] * vol
        fx *= 0.55

        # duck the music under speech
        envv = np.convolve(np.abs(voice), np.ones(int(0.05 * SR)) / int(0.05 * SR), mode="same")
        talking = (envv > 0.01).astype(np.float32)
        duck = np.zeros_like(talking)
        g = 0.0
        att, rel = 1 - math.exp(-1 / (0.08 * SR)), 1 - math.exp(-1 / (0.6 * SR))
        for i in range(0, len(talking), 64):
            target = talking[i]
            g += (target - g) * (1 - (1 - (att if target > g else rel)) ** 64)
            duck[i:i + 64] = g
        mixd = bed * (1.0 - 0.7 * duck)[:, None] + (voice + fx)[:, None]
        mixd /= max(1.0, float(np.max(np.abs(mixd))) / 0.95)
        with wave.open(str(dest_wav), "wb") as w:
            w.setnchannels(2)
            w.setsampwidth(2)
            w.setframerate(SR)
            w.writeframes((mixd * 32767).astype(np.int16).tobytes())

    # --- extras for the website ---
    def write_meta(self, dest):
        chapters = [{"title": t, "t": round(s, 2)} for t, s in self.chapters]
        dest.with_suffix(".chapters.json").write_text(json.dumps(chapters, indent=1, ensure_ascii=False), encoding="utf8")

        def ts(x):
            return f"{int(x // 3600):02d}:{int(x % 3600 // 60):02d}:{x % 60:06.3f}"

        vtt = ["WEBVTT", ""]
        for a, b, text in sorted(self.hindi):
            vtt += [f"{ts(a)} --> {ts(b)} line:8% position:50% align:center", text, ""]
        dest.with_suffix(".hi.vtt").write_text("\n".join(vtt), encoding="utf8")

    def render_loop(self, dest, shot=1.0):
        """A silent sizzle loop for the landing page: each feature's best moment, one a second."""
        m = dict(self.montage)
        self.montage = dict(m, shot=shot, dur=shot * len(m["shots"]))
        enc = Encoder(dest, 1280, 720, crf=27)
        for i in range(int(self.montage["dur"] * FPS)):
            img = self.montage_frame(i / FPS)
            enc.write(cv2.resize(finish(img, i / FPS), (1280, 720), interpolation=cv2.INTER_AREA))
        enc.close()
        self.montage = m


LOWER_BAND = np.zeros((380, W, 4), np.uint8)
LOWER_BAND[..., 3] = (np.linspace(0, 1, 380) ** 1.6 * 190).astype(np.uint8)[:, None]
LOWER_BAND[..., :3] = (6, 8, 16)


def deliver(master, dest, kbps=2400):
    """The 1080p MP4 for the web: two passes at a fixed bitrate, so the grain can't balloon the file."""
    log = str(dest.with_suffix(".x264"))
    common = ["-c:v", "libx264", "-preset", "slow", "-b:v", f"{kbps}k", "-maxrate", f"{kbps * 2}k", "-bufsize", f"{kbps * 4}k",
              "-pix_fmt", "yuv420p", "-g", "60", "-passlogfile", log]
    subprocess.run([FF, "-y", "-loglevel", "error", "-i", str(master), *common, "-pass", "1", "-an", "-f", "mp4", os.devnull], check=True)
    subprocess.run([FF, "-y", "-loglevel", "error", "-i", str(master), *common, "-pass", "2", "-c:a", "copy", "-movflags", "+faststart", str(dest)], check=True)
    for f in dest.parent.glob(dest.stem + ".x264*"):
        f.unlink()


def main():
    out, dest = pathlib.Path(sys.argv[1]), pathlib.Path(sys.argv[2])
    film = Film(out)
    part = [int(float(x) * FPS) for x in os.environ["DEMO_RANGE"].split(":")] if os.environ.get("DEMO_RANGE") else None
    silent = dest.with_suffix(".video.mp4")
    film.render(silent, part)
    if part:
        silent.replace(dest)
        sys.exit(f"wrote a silent preview of {part[0] / FPS:.0f}-{part[1] / FPS:.0f}s to {dest}")
    wav = dest.with_suffix(".wav")
    film.mix_audio(wav)
    master = dest.with_suffix(".master.mp4")  # CRF 20 with grain: ~240 MB, too big to ship; everything below is cut from it
    subprocess.run([FF, "-y", "-loglevel", "error", "-i", str(silent), "-i", str(wav), "-c:v", "copy", "-c:a", "aac", "-b:a", "192k", "-shortest", str(master)], check=True)
    silent.unlink()
    wav.unlink()
    deliver(master, dest)
    print("wrote", dest, f"{dest.stat().st_size / 1e6:.1f} MB")
    film.write_meta(dest)
    base = dest.with_name(dest.stem)
    subprocess.run([FF, "-y", "-loglevel", "error", "-i", str(master), "-vf", "scale=1280:720:flags=area", "-c:v", "libx264", "-preset", "medium", "-crf", "24",
                    "-c:a", "aac", "-b:a", "128k", "-movflags", "+faststart", f"{base}-720.mp4"], check=True)
    subprocess.run([FF, "-y", "-loglevel", "error", "-i", str(master), "-c:v", "libvpx-vp9", "-crf", "34", "-b:v", "0", "-row-mt", "1", "-cpu-used", "4", "-deadline", "good",
                    "-c:a", "libopus", "-b:a", "128k", f"{base}.webm"], check=True)
    loop = pathlib.Path(f"{base}-loop.mp4")
    film.render_loop(loop)
    subprocess.run([FF, "-y", "-loglevel", "error", "-i", str(master), "-ss", f"{film.scenes['intro'].start + 4.0:.2f}", "-frames:v", "1", "-q:v", "3", f"{base}.jpg"], check=True)
    master.unlink()
    for f in (dest, pathlib.Path(f"{base}-720.mp4"), pathlib.Path(f"{base}.webm"), loop):
        print(f"  {f.name}: {f.stat().st_size / 1e6:.1f} MB")


if __name__ == "__main__":
    main()
