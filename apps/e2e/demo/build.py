"""
Edits the demo video from the recordings: cuts and speeds the waits, lines each scene up
with its narration, puts a "main feature" card before each feature (on the beat of the
music), lays out side-by-side laptops and the phone, adds word-by-word subtitles, smooth
transitions, the music and the mix, and writes an H.264 MP4.

  python demo/build.py <DEMO_OUT> <output.mp4>

The music is a licensed track kept outside the repo, at <DEMO_OUT>/<script.json music.file>.
DEMO_RANGE=40:60 renders only those seconds, silent: a quick look at a few transitions.
"""
import bisect, json, math, os, pathlib, subprocess, sys, wave
import numpy as np
from PIL import Image, ImageDraw, ImageFilter, ImageFont
import imageio_ffmpeg

FF = imageio_ffmpeg.get_ffmpeg_exe()
OUT = pathlib.Path(sys.argv[1])
DEST = pathlib.Path(sys.argv[2])
REC, VOICE = OUT / "rec", OUT / "voice"
SCRIPT = json.loads((pathlib.Path(__file__).parent / "script.json").read_text(encoding="utf8"))
W, H, FPS, SR = 1920, 1080, 30, 48000
XF = 0.5  # crossfade between two scenes that have no card between them
CARD = 1.88  # a "main feature" card (scenes.mjs renders it this long)
DISSOLVE = 0.5  # a cut inside a scene (a page load, a long wait) becomes a dissolve this long
CARDS = {c["id"]: c for c in SCRIPT["cards"]}

FONT = "C:/Windows/Fonts/"
f_sub = ImageFont.truetype(FONT + "seguisb.ttf", 40)
f_label = ImageFont.truetype(FONT + "seguisb.ttf", 26)
f_big = ImageFont.truetype(FONT + "segoeuib.ttf", 76)
f_mid = ImageFont.truetype(FONT + "segoeui.ttf", 34)

# id, recording, cameras, layout, from/to marks, fit (match narration), narration lead, caption height
SCENES = [
    dict(id="intro", rec="intro", layout="full", fit=False, lead=1.15, cap=1000),
    dict(id="build", rec="build"),
    dict(id="collab", rec="together", cams=["aditi", "rahul"], layout="split", start="collab", end="offline"),
    dict(id="offline", rec="together", cams=["aditi", "rahul"], layout="split", start="offline", end="end"),
    dict(id="ai", rec="ai"),
    dict(id="voice", rec="voice", fit=False, lead=0.15, cues={"command": "command"}, cap=780),
    dict(id="studio", rec="studio"),
    dict(id="call", rec="call", cams=["aditi", "rahul"], layout="split"),
    dict(id="history", rec="history", cap=800),
    dict(id="phone", rec="phone", layout="phone"),
    dict(id="outro", rec="outro", layout="full", fit=False, lead=1.5, cap=1036),
]


def clamp(x, a=0.0, b=1.0):
    return max(a, min(b, x))


def smooth(x):
    x = clamp(x)
    return x * x * (3 - 2 * x)


def ease_out(x):
    return 1 - (1 - clamp(x)) ** 3


# ---------- the music's beat (cards land on it) ----------

def load_audio(path, channels=1):
    raw = subprocess.run([FF, "-loglevel", "error", "-i", str(path), "-f", "f32le", "-ac", str(channels), "-ar", str(SR), "-"], capture_output=True, check=True).stdout
    a = np.frombuffer(raw, dtype=np.float32)
    return a.reshape(-1, channels) if channels > 1 else a


MUSIC = load_audio(OUT / SCRIPT["music"]["file"], 2)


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


BEAT, PHASE = beat_grid(MUSIC)
print(f"music: beat {BEAT:.4f}s ({60 / BEAT:.1f} bpm), phase {PHASE:.2f}s")


def nearest_beat(t, earliest):
    k = round((t - PHASE) / BEAT)
    b = PHASE + k * BEAT
    while b < earliest:
        b += BEAT
    return b


# ---------- timing ----------

def pieces_for(t0, t1, speeds, fit=1.0):
    """Map raw [t0,t1] → output time: played pieces (at a speed) and dissolves across cuts and long waits."""
    cuts = sorted([(a, b, f) for a, b, f in speeds if b > t0 and a < t1])
    out, cur, o = [], t0, 0.0

    def play(a, b, rate):
        nonlocal o
        d = (b - a) / rate
        out.append((a, b, o, o + d, "play"))
        o += d

    for a, b, f in cuts:
        a, b = max(a, t0), min(b, t1)
        if a > cur:
            play(cur, a, fit)
        if f == 0 or f >= 3:  # racing through a wait looks jumpy: dissolve across it
            d = DISSOLVE if f == 0 else max(DISSOLVE, (b - a) / f / fit)
            out.append((a, b, o, o + d, "dissolve"))
            o += d
        else:
            play(a, b, f * fit)
        cur = b
    if t1 > cur:
        play(cur, t1, fit)
    return out, o


def out_time(pieces, raw_t):
    for ra, rb, oa, ob, _ in pieces:
        if ra <= raw_t <= rb:
            return oa + (ob - oa) * ((raw_t - ra) / (rb - ra) if rb > ra else 0)
    return pieces[-1][3]


class Clip:
    """One camera's frames with a raw→output time map. Frames that arrive a little late during
    motion are blended with the next one, so movement stays smooth at the video's 30 fps."""

    def __init__(self, folder, pieces):
        info = json.loads((folder / "frames.json").read_text())
        self.folder = folder
        self.frames = info["frames"]
        self.times = [f["t"] for f in self.frames]
        self.pieces = pieces
        self.cache = {}

    def at(self, raw):
        return max(0, bisect.bisect_right(self.times, raw) - 1)

    def after(self, raw):
        return min(len(self.times) - 1, bisect.bisect_left(self.times, raw))

    def interp(self, raw):
        i = self.at(raw)
        j = i + 1
        if j < len(self.times):
            gap = self.times[j] - self.times[i]
            if 0 < gap <= 0.12 and raw > self.times[i]:
                w = round((raw - self.times[i]) / gap * 4) / 4  # quarter steps keep the cache useful
                if w >= 1:
                    return ((j, 1.0),)
                if w > 0:
                    return ((i, 1 - w), (j, w))
        return ((i, 1.0),)

    def sample(self, out_t):
        for ra, rb, oa, ob, mode in self.pieces:
            if out_t < ob:
                k = (out_t - oa) / (ob - oa) if ob > oa else 1.0
                if mode == "dissolve":
                    k = round(smooth(k) * 15) / 15
                    i, j = self.at(ra), self.after(rb)
                    return ((i, 1.0),) if k <= 0 else ((j, 1.0),) if k >= 1 else ((i, 1 - k), (j, k))
                return self.interp(ra + (rb - ra) * k)
        return ((self.at(self.pieces[-1][1]), 1.0),)

    def load(self, i):
        if i not in self.cache:
            if len(self.cache) > 8:
                self.cache.pop(next(iter(self.cache)))
            im = Image.open(self.folder / self.frames[i]["file"])
            self.cache[i] = im.convert("RGBA" if im.mode in ("RGBA", "LA", "P") else "RGB")
        return self.cache[i]

    def image(self, samples):
        (i, _), *rest = samples
        im = self.load(i)
        if rest:
            j, w = rest[0]
            im = Image.blend(im, self.load(j), w)
        return im


def audio_info(key):
    return json.loads((VOICE / f"{key}.json").read_text(encoding="utf8"))


# ---------- graphics ----------

def brand_bg(strength=0.55, base=(6, 7, 11)):
    """Dark backdrop with soft brand-colored glows (matches the intro)."""
    bg = Image.new("RGB", (W, H), base)
    glow = Image.new("RGB", (W, H), (0, 0, 0))
    d = ImageDraw.Draw(glow)
    d.ellipse([-300, -380, 700, 520], fill=(47, 99, 255))
    d.ellipse([1300, 600, 2250, 1450], fill=(239, 107, 58))
    d.ellipse([700, 520, 1250, 1100], fill=(123, 85, 231))
    glow = glow.filter(ImageFilter.GaussianBlur(160))
    return Image.blend(bg, glow, strength)


BG = brand_bg()
VEIL = brand_bg(0.32, (4, 5, 10))  # what a scene sinks into behind a card


def split_bg():
    im = BG.copy()
    d = ImageDraw.Draw(im)
    d.ellipse([20, 52, 38, 70], fill=(47, 99, 255))
    d.text((50, 61), "Aditi's laptop", font=f_label, fill=(255, 255, 255), anchor="lm")
    d.text((1880, 61), "Rahul's laptop", font=f_label, fill=(255, 255, 255), anchor="rm")
    tw = d.textlength("Rahul's laptop", font=f_label)
    d.ellipse([1880 - tw - 30, 52, 1880 - tw - 12, 70], fill=(239, 107, 58))
    return im


SPLIT_READY = split_bg()


def split_frame(a, b):
    im = SPLIT_READY.copy()
    im.paste(a.resize((936, 878), Image.LANCZOS), (16, 92))
    im.paste(b.resize((936, 878), Image.LANCZOS), (968, 92))
    return im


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
    d.rounded_rectangle([sx + sw / 2 - 60, sy + 14, sx + sw / 2 + 60, sy + 44], radius=15, fill=(12, 12, 14, 255))  # camera island
    d.text((1010, 470), "On your phone, too.", font=f_big, fill=(255, 255, 255), anchor="lm")
    d.text((1014, 560), "The same live board, made for touch.", font=f_mid, fill=(200, 205, 222), anchor="lm")
    d.text((1014, 612), "Install it like an app: no store needed.", font=f_mid, fill=(200, 205, 222), anchor="lm")
    return body, (sx, sy, sw, sh)


PHONE, PHONE_SCREEN = phone_layer()


def phone_frame(screen):
    im = BG.copy()
    sx, sy, sw, sh = PHONE_SCREEN
    im.paste(screen.resize((sw, sh), Image.LANCZOS), (sx, sy))
    im.paste(PHONE, (0, 0), PHONE)
    return im


def fit_full(im):
    return im if im.size == (W, H) else im.resize((W, H), Image.LANCZOS)


def zoom(im, z):
    """Push in on the center by z (≥ 1)."""
    if z <= 1.0005:
        return im
    cw, ch = W / z, H / z
    x0, y0 = (W - cw) / 2, (H - ch) / 2
    return im.resize((W, H), Image.BILINEAR, box=(x0, y0, x0 + cw, y0 + ch))


def soft(im, r):
    """A cheap, smooth-looking blur of radius r (done small, then scaled back up)."""
    if r < 0.3:
        return im
    small = im.resize((W // 4, H // 4), Image.BILINEAR).filter(ImageFilter.GaussianBlur(max(0.6, r / 4)))
    blurred = small.resize((W, H), Image.BILINEAR)
    return blurred if r >= 4 else Image.blend(im, blurred, r / 4)


def subtitle(im, words, now, y):
    """One line of captions; words already spoken are white, the rest dimmed."""
    if not words:
        return
    text = " ".join(w["show"] for w in words)
    tw = ImageDraw.Draw(im).textlength(text, font=f_sub)
    a = min(1.0, (now - (words[0]["at"] - 0.12)) / 0.15, (words[-1]["till"] - now) / 0.15)
    a = clamp(a)
    bw, bh = int(tw + 52), 68
    layer = Image.new("RGBA", (bw, bh), (0, 0, 0, 0))
    d = ImageDraw.Draw(layer)
    d.rounded_rectangle([0, 0, bw - 1, bh - 1], radius=18, fill=(10, 12, 20, int(185 * a)))
    x = 26
    for w in words:
        said = now >= w["at"] - 0.04
        d.text((x, bh / 2), w["show"], font=f_sub, fill=(255, 255, 255, int((255 if said else 140) * a)), anchor="lm")
        x += d.textlength(w["show"] + " ", font=f_sub)
    im.paste(layer, (int(W / 2 - bw / 2), int(y - bh / 2)), layer)


def caption_lines(key, offset):
    """Narration words (with the script's punctuation) grouped into short lines, timed absolutely."""
    info = audio_info(key)
    tokens = info["text"].replace("...", "…").split()
    words = info["words"]
    shows = tokens if len(tokens) == len(words) else [w["text"] for w in words]
    items = [dict(show=s, at=offset + w["start"], end=offset + w["end"]) for s, w in zip(shows, words)]
    lines, cur = [], []
    for it in items:
        cur.append(it)
        text = " ".join(x["show"] for x in cur)
        if len(text) > 34 or (it["show"][-1] in ".?!…," and len(text) > 14):
            lines.append(cur)
            cur = []
    if cur:
        lines.append(cur)
    for i, line in enumerate(lines):
        nxt = lines[i + 1][0]["at"] - 0.05 if i + 1 < len(lines) else line[-1]["end"] + 0.6
        for w in line:
            w["till"] = min(nxt, line[-1]["end"] + 0.6)
    return lines


# ---------- assemble the timeline ----------

def card_clip(key):
    folder = REC / f"card-{key}" / "main"
    frames = json.loads((folder / "frames.json").read_text())["frames"]
    return Clip(folder, pieces_for(frames[0]["t"], frames[-1]["t"], [])[0])


items, cues, captions, whooshes = [], [], [], []
t = 0.0
for sc in SCENES:
    folder = REC / sc["rec"]
    sess = json.loads((folder / "session.json").read_text())
    cams = sc.get("cams", ["main"])
    marks = sess["marks"]
    first = json.loads((folder / cams[0] / "frames.json").read_text())["frames"]
    t0 = marks[sc["start"]] if "start" in sc else first[0]["t"]
    t1 = marks[sc.get("end", "end")]
    speeds = []
    for sp in sess["speeds"]:
        a, b = marks[sp["from"]], marks[sp["to"]]
        f = sp["factor"] if "factor" in sp else max(1.0, (b - a) / max(0.01, sp["seconds"]))  # squeeze only speeds up
        speeds.append((a, b, f))
    _, raw_len = pieces_for(t0, t1, speeds)
    narr = audio_info(sc["id"])["duration"]
    lead = sc.get("lead", 0.35)
    want = lead + narr + 0.75
    g = 1.0
    if sc.get("fit", True):
        g = min(1.6, max(0.75, raw_len / want))
    pieces, length = pieces_for(t0, t1, speeds, g)
    dur = max(length, want)

    prev = items[-1] if items else None
    if sc["id"] in CARDS:
        # The card starts on the beat nearest the scene's natural end (never over its words),
        # and the outgoing scene keeps playing underneath while it can.
        said = prev["start"] + prev["said"] + 0.3
        c0 = nearest_beat(min(t, prev["start"] + prev["length"] + 0.2), said)  # don't sit on a frozen frame
        prev["dur"] = max(prev["dur"], c0 - prev["start"])  # no gap before a late beat
        items.append(dict(kind="card", id=sc["id"], start=c0, dur=CARD, prev=prev, clips=[card_clip(sc["id"])]))
        whooshes.append(c0)
        t = c0 + CARD
        start = t
    else:
        start = t if prev is None else t - XF
    item = dict(kind="scene", sc=sc, start=start, dur=dur, length=length, said=lead + narr,
                clips=[Clip(folder / c, pieces) for c in cams])
    if items and items[-1]["kind"] == "card":
        items[-1]["next"] = item
    items.append(item)
    cues.append((sc["id"], start + lead))
    captions.extend(caption_lines(sc["id"], start + lead))
    for mark, key in sc.get("cues", {}).items():
        cues.append((key, start + out_time(pieces, marks[mark])))  # its words are already on screen in the listening bubble
    held = max(0.0, dur - length)
    print(f"{sc['id']:8s} start {start:6.2f}  dur {dur:5.2f}  (raw {raw_len:5.2f}, fit x{g:.2f}, held {held:.2f}s)")
    t = start + dur
TOTAL = t
print(f"total {TOTAL:.1f}s")


def scene_frame(item, local):
    sc = item["sc"]
    lt = clamp(local, 0.0, item["length"] - 1e-3)
    samples = tuple(c.sample(lt) for c in item["clips"])
    if item.get("key") != samples:
        ims = [c.image(s) for c, s in zip(item["clips"], samples)]
        if sc.get("layout") == "split":
            base = split_frame(*ims)
        elif sc.get("layout") == "phone":
            base = phone_frame(ims[0])
        else:
            base = fit_full(ims[0])
        item["key"], item["base"] = samples, base
    return item["base"]


def card_frame(item, local):
    """The outgoing scene pushes in and sinks into a blurred brand veil; the card plays on top;
    then the next scene comes into focus underneath as the card lifts away."""
    prev, nxt = item["prev"], item["next"]
    a = smooth(local / 0.55)  # in
    b = smooth((local - 1.45) / (CARD - 1.45))  # out, in step with the card lifting away
    swap = smooth((local - 0.78) / 0.3)
    layers = []
    if swap < 1:
        p = scene_frame(prev, item["start"] - prev["start"] + local) if prev["kind"] == "scene" else VEIL
        layers.append((soft(zoom(p, 1 + 0.10 * smooth(local / 1.1)), 26 * a), 1 - swap))
    if swap > 0:
        if "next_im" not in item:
            item["next_im"] = scene_frame(nxt, 0).copy()
        z = 1.08 - 0.08 * ease_out((local - 0.9) / (CARD - 0.9))
        layers.append((soft(zoom(item["next_im"], z), 26 * (1 - b)), swap))
    im = layers[0][0] if len(layers) == 1 else Image.blend(layers[0][0], layers[1][0], swap)
    veil = 0.82 * a * (1 - b)
    if veil > 0:
        im = Image.blend(im, VEIL, veil)
    clip = item["clips"][0]
    over = clip.image(clip.sample(clamp(local, 0, CARD - 1e-3)))
    im = im.copy()  # it may still be a scene's cached frame
    im.paste(over, (0, 0), over)
    return im


def caption_y(item):
    return item["sc"].get("cap") or {"split": 1026, "phone": 1030}.get(item["sc"].get("layout"), 930)


# ---------- video ----------

silent = DEST.with_suffix(".video.mp4")
enc = subprocess.Popen([FF, "-y", "-loglevel", "error", "-f", "rawvideo", "-pix_fmt", "rgb24", "-s", f"{W}x{H}", "-r", str(FPS), "-i", "-",
                        "-c:v", "libx264", "-preset", "medium", "-crf", "20", "-pix_fmt", "yuv420p", "-tune", "animation", "-g", "60", str(silent)], stdin=subprocess.PIPE)
n = int(TOTAL * FPS)
PART = [int(float(x) * FPS) for x in os.environ["DEMO_RANGE"].split(":")] if os.environ.get("DEMO_RANGE") else None
for i in range(*(PART or (0, n))):
    now = i / FPS
    live = [it for it in items if it["start"] <= now < it["start"] + it["dur"]]
    card = next((it for it in live if it["kind"] == "card"), None)
    if card:
        im, main = card_frame(card, now - card["start"]), None
    else:
        scenes = [it for it in live if it["kind"] == "scene"][-2:]
        if len(scenes) == 2:
            a_it, b_it = scenes
            k = smooth((now - b_it["start"]) / XF)
            im = Image.blend(scene_frame(a_it, now - a_it["start"]), scene_frame(b_it, now - b_it["start"]), k)
            main = b_it if k > 0.5 else a_it
        else:
            main = scenes[0]
            im = scene_frame(main, now - main["start"]).copy()
    if main is not None:
        for line in captions:
            if line[0]["at"] - 0.12 <= now < line[-1]["till"]:
                subtitle(im, line, now, caption_y(main))
                break
    enc.stdin.write(im.convert("RGB").tobytes())
    if i % 300 == 0:
        print(f"  frame {i}/{n}", flush=True)
enc.stdin.close()
enc.wait()
if PART:
    silent.replace(DEST)
    sys.exit(f"wrote a silent preview of {PART[0] / FPS:.0f}-{PART[1] / FPS:.0f}s to {DEST}")


# ---------- audio ----------

N = int((TOTAL + 0.5) * SR)
voice = np.zeros(N, np.float32)
for key, at in cues:
    clip = load_audio(VOICE / f"{key}.mp3")
    s = int(at * SR)
    e = min(N, s + len(clip))
    voice[s:e] += clip[: e - s] * (0.9 if key == "command" else 1.0)

# speech at a steady level (~-18 dBFS RMS while talking)
spoken = np.abs(voice) > 0.003
voice *= 0.125 / max(1e-4, float(np.sqrt(np.mean(voice[spoken] ** 2))))

# the music: from its start, faded out with the outro
bed = np.zeros((N, 2), np.float32)
m = MUSIC[:N]
bed[: len(m)] = m
bed *= 0.07 / max(1e-4, float(np.sqrt(np.mean(bed[: int(TOTAL * SR)] ** 2))))
tt = np.arange(N) / SR
bed *= (np.clip((TOTAL - 0.3 - tt) / 3.5, 0, 1) ** 1.5)[:, None]

# a soft whoosh as each card sweeps in
rng = np.random.default_rng(3)
fx = np.zeros(N, np.float32)
for at in whooshes:
    a, b = int((at - 0.1) * SR), int((at + 0.6) * SR)
    noise = rng.standard_normal(b - a).astype(np.float32)
    x = np.linspace(0, 1, b - a)
    out, acc = np.zeros_like(noise), 0.0
    cut = 0.015 + 0.22 * np.sin(np.pi * x) ** 2  # the filter opens and closes: a swish
    for k in range(len(noise)):
        acc += cut[k] * (noise[k] - acc)
        out[k] = acc
    fx[a:b] += 0.05 * out * np.sin(np.pi * x) ** 2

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
mix = bed * (1.0 - 0.7 * duck)[:, None] + (voice + fx)[:, None]
mix /= max(1.0, float(np.max(np.abs(mix))) / 0.95)
wav = DEST.with_suffix(".wav")
with wave.open(str(wav), "wb") as w:
    w.setnchannels(2)
    w.setsampwidth(2)
    w.setframerate(SR)
    w.writeframes((mix * 32767).astype(np.int16).tobytes())

subprocess.run([FF, "-y", "-loglevel", "error", "-i", str(silent), "-i", str(wav), "-c:v", "copy", "-c:a", "aac", "-b:a", "192k", "-shortest", "-movflags", "+faststart", str(DEST)], check=True)
silent.unlink()
wav.unlink()
print("wrote", DEST, f"{DEST.stat().st_size / 1e6:.1f} MB")
