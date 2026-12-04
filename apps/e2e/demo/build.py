"""
Edits the demo video from the recordings: cuts and speeds the waits, lines each scene up
with its narration, lays out side-by-side laptops and the phone, adds chapter titles,
word-by-word subtitles, crossfades, music and the mix, and writes an H.264 MP4.

  python demo/build.py <DEMO_OUT> <output.mp4>
"""
import bisect, json, math, pathlib, subprocess, sys, wave
import numpy as np
from PIL import Image, ImageDraw, ImageFilter, ImageFont
import imageio_ffmpeg

FF = imageio_ffmpeg.get_ffmpeg_exe()
OUT = pathlib.Path(sys.argv[1])
DEST = pathlib.Path(sys.argv[2])
REC, VOICE = OUT / "rec", OUT / "voice"
W, H, FPS, SR = 1920, 1080, 30, 48000
XF = 0.45  # crossfade between scenes

FONT = "C:/Windows/Fonts/"
f_sub = ImageFont.truetype(FONT + "seguisb.ttf", 40)
f_chip = ImageFont.truetype(FONT + "seguisb.ttf", 30)
f_label = ImageFont.truetype(FONT + "seguisb.ttf", 26)
f_big = ImageFont.truetype(FONT + "segoeuib.ttf", 76)
f_mid = ImageFont.truetype(FONT + "segoeui.ttf", 34)

# id, recording, cameras, layout, from/to marks, chapter, fit (match narration), narration lead
SCENES = [
    dict(id="intro", rec="intro", layout="full", fit=False, lead=1.15, cap=1000),
    dict(id="build", rec="build", chapter="Notes, shapes & connectors"),
    dict(id="collab", rec="together", cams=["aditi", "rahul"], layout="split", start="collab", end="offline", chapter="Real-time collaboration"),
    dict(id="offline", rec="together", cams=["aditi", "rahul"], layout="split", start="offline", end="end", chapter="Works offline"),
    dict(id="ai", rec="ai", chapter="AI that builds your board"),
    dict(id="voice", rec="voice", fit=False, lead=0.15, chapter="Voice commands", cues={"command": "command"}, cap=780),
    dict(id="studio", rec="studio", chapter="Dashboards, decks & 3D"),
    dict(id="call", rec="call", cams=["aditi", "rahul"], layout="split", chapter="Video calls"),
    dict(id="history", rec="history", chapter="Time travel", cap=800),
    dict(id="phone", rec="phone", layout="phone", chapter="On your phone"),
    dict(id="outro", rec="outro", layout="full", fit=False, lead=1.5, cap=1036),
]


# ---------- timing ----------

class Clip:
    """One camera's frames with a raw→output time map (cuts, speed-ups, overall fit)."""

    def __init__(self, folder, t0, t1, pieces):
        info = json.loads((folder / "frames.json").read_text())
        self.folder = folder
        self.frames = [f for f in info["frames"]]
        self.times = [f["t"] for f in self.frames]
        self.pieces = pieces  # [(raw_a, raw_b, out_a, out_b)]
        self.cache = (None, None)

    def index(self, out_t):
        raw = raw_time(self.pieces, out_t)
        return max(0, bisect.bisect_right(self.times, raw) - 1)

    def image(self, out_t):
        i = self.index(out_t)
        if self.cache[0] != i:
            im = Image.open(self.folder / self.frames[i]["file"]).convert("RGB")
            self.cache = (i, im)
        return self.cache[1]


def pieces_for(t0, t1, speeds, fit=1.0):
    """Piecewise map raw [t0,t1] → output time, with speed segments then a global factor."""
    cuts = sorted([(a, b, f) for a, b, f in speeds if b > t0 and a < t1])
    out, cur, o = [], t0, 0.0
    for a, b, f in cuts:
        a, b = max(a, t0), min(b, t1)
        if a > cur:
            out.append((cur, a, o, o + (a - cur) / fit)); o += (a - cur) / fit
        d = 0.0 if f == 0 else (b - a) / f / fit
        out.append((a, b, o, o + d)); o += d
        cur = b
    if t1 > cur:
        out.append((cur, t1, o, o + (t1 - cur) / fit)); o += (t1 - cur) / fit
    return out, o


def raw_time(pieces, out_t):
    for ra, rb, oa, ob in pieces:
        if out_t < ob and ob > oa:
            return ra + (rb - ra) * (out_t - oa) / (ob - oa)
    return pieces[-1][1]


def out_time(pieces, raw_t):
    for ra, rb, oa, ob in pieces:
        if ra <= raw_t <= rb:
            return oa + (ob - oa) * ((raw_t - ra) / (rb - ra) if rb > ra else 0)
    return pieces[-1][3]


def audio_info(key):
    return json.loads((VOICE / f"{key}.json").read_text(encoding="utf8"))


# ---------- graphics ----------

def rounded(draw, box, r, **kw):
    draw.rounded_rectangle(box, radius=r, **kw)


def brand_bg(seed=0):
    """Dark backdrop with soft brand-colored glows (matches the intro)."""
    bg = Image.new("RGB", (W, H), (6, 7, 11))
    glow = Image.new("RGB", (W, H), (0, 0, 0))
    d = ImageDraw.Draw(glow)
    d.ellipse([-300, -380, 700, 520], fill=(47, 99, 255))
    d.ellipse([1300, 600, 2250, 1450], fill=(239, 107, 58))
    d.ellipse([700, 520, 1250, 1100], fill=(123, 85, 231))
    glow = glow.filter(ImageFilter.GaussianBlur(160))
    return Image.blend(bg, glow, 0.55)


SPLIT_BG = brand_bg()
PHONE_BG = brand_bg()


def split_bg():
    im = SPLIT_BG.copy()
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
    rounded(d, [sx - 18, sy - 18, sx + sw + 18, sy + sh + 18], 70, fill=(22, 24, 30, 255), outline=(90, 94, 110, 255), width=3)
    mask = Image.new("L", (W, H), 0)
    ImageDraw.Draw(mask).rounded_rectangle([sx, sy, sx + sw, sy + sh], radius=52, fill=255)
    body.putalpha(Image.fromarray(np.minimum(np.array(body.getchannel("A")), 255 - np.array(mask))))
    d = ImageDraw.Draw(body)
    rounded(d, [sx + sw / 2 - 60, sy + 14, sx + sw / 2 + 60, sy + 44], 15, fill=(12, 12, 14, 255))  # camera island
    d.text((1010, 470), "On your phone, too.", font=f_big, fill=(255, 255, 255), anchor="lm")
    d.text((1014, 560), "The same live board, made for touch.", font=f_mid, fill=(200, 205, 222), anchor="lm")
    d.text((1014, 612), "Install it like an app: no store needed.", font=f_mid, fill=(200, 205, 222), anchor="lm")
    return body, (sx, sy, sw, sh)


PHONE, PHONE_SCREEN = phone_layer()


def phone_frame(screen):
    im = PHONE_BG.copy()
    sx, sy, sw, sh = PHONE_SCREEN
    im.paste(screen.resize((sw, sh), Image.LANCZOS), (sx, sy))
    im.paste(PHONE, (0, 0), PHONE)
    return im


def fit_full(im):
    return im if im.size == (W, H) else im.resize((W, H), Image.LANCZOS)


CHIPS = {}


def chip(im, text, alpha, y):
    if alpha <= 0:
        return
    if text not in CHIPS:
        tw = ImageDraw.Draw(im).textlength(text, font=f_chip)
        w, h, pad = int(tw + 96), 56, 24
        layer = Image.new("RGBA", (w + pad * 2, h + pad * 2), (0, 0, 0, 0))
        sh = Image.new("RGBA", layer.size, (0, 0, 0, 0))
        ImageDraw.Draw(sh).rounded_rectangle([pad, pad + 8, pad + w, pad + h + 8], radius=28, fill=(20, 30, 80, 120))
        layer.alpha_composite(sh.filter(ImageFilter.GaussianBlur(10)))
        d = ImageDraw.Draw(layer)
        d.rounded_rectangle([pad, pad, pad + w, pad + h], radius=28, fill=(47, 99, 255, 240))
        d.ellipse([pad + 22, pad + 22, pad + 34, pad + 34], fill=(255, 255, 255, 255))
        d.text((pad + 48, pad + 28), text, font=f_chip, fill=(255, 255, 255, 255), anchor="lm")
        CHIPS[text] = layer
    layer = CHIPS[text]
    if alpha < 1:
        layer = layer.copy()
        layer.putalpha(layer.getchannel("A").point(lambda v: int(v * alpha)))
    lift = int((1 - alpha) * 14)
    im.paste(layer, (int(W / 2 - layer.width / 2), int(y - 24 + lift)), layer)


def subtitle(im, words, now, y):
    """One line of captions; words already spoken are white, the rest dimmed."""
    if not words:
        return
    text = " ".join(w["show"] for w in words)
    tw = ImageDraw.Draw(im).textlength(text, font=f_sub)
    a = min(1.0, (now - (words[0]["at"] - 0.12)) / 0.15, (words[-1]["till"] - now) / 0.15)
    a = max(0.0, min(1.0, a))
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
            lines.append(cur); cur = []
    if cur:
        lines.append(cur)
    for i, line in enumerate(lines):
        nxt = lines[i + 1][0]["at"] - 0.05 if i + 1 < len(lines) else line[-1]["end"] + 0.6
        for w in line:
            w["till"] = min(nxt, line[-1]["end"] + 0.6)
    return lines


# ---------- assemble the timeline ----------

timeline, cues, captions = [], [], []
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
    clips = [Clip(folder / c, t0, t1, pieces) for c in cams]
    timeline.append(dict(sc=sc, start=t, dur=dur, clips=clips, length=length))
    cues.append((sc["id"], t + lead))
    captions.extend(caption_lines(sc["id"], t + lead))
    for mark, key in sc.get("cues", {}).items():
        at = t + out_time(pieces, marks[mark])
        cues.append((key, at))  # its words are already on screen in the listening bubble
    print(f"{sc['id']:8s} start {t:6.2f}  dur {dur:5.2f}  (raw {raw_len:5.2f}, fit x{g:.2f})")
    t += dur - XF
TOTAL = t + XF
print(f"total {TOTAL:.1f}s")


def scene_frame(item, local):
    sc = item["sc"]
    lt = max(0.0, min(local, item["length"] - 1e-3))
    key = tuple(c.index(lt) for c in item["clips"])
    if item.get("key") != key:
        ims = [c.image(lt) for c in item["clips"]]
        if sc.get("layout") == "split":
            base = split_frame(*ims)
        elif sc.get("layout") == "phone":
            base = phone_frame(ims[0])
        else:
            base = fit_full(ims[0])
        item["key"], item["base"] = key, base
    im = item["base"].copy()
    if sc.get("chapter"):
        a = min(1.0, max(0.0, (local - 0.35) / 0.35)) * min(1.0, max(0.0, (3.4 - local) / 0.4))
        chip(im, sc["chapter"], a, 18 if sc.get("layout") in ("split", "phone") else 96)
    return im


def caption_y(item):
    return item["sc"].get("cap") or {"split": 1026, "phone": 1030}.get(item["sc"].get("layout"), 930)


# ---------- video ----------

silent = DEST.with_suffix(".video.mp4")
enc = subprocess.Popen([FF, "-y", "-loglevel", "error", "-f", "rawvideo", "-pix_fmt", "rgb24", "-s", f"{W}x{H}", "-r", str(FPS), "-i", "-",
                        "-c:v", "libx264", "-preset", "medium", "-crf", "21", "-pix_fmt", "yuv420p", "-tune", "animation", str(silent)], stdin=subprocess.PIPE)
n = int(TOTAL * FPS)
for i in range(n):
    now = i / FPS
    live = [it for it in timeline if it["start"] <= now < it["start"] + it["dur"]]
    frames = []
    for it in live:
        frames.append((it, scene_frame(it, now - it["start"])))
    if len(frames) == 2:
        (a_it, a), (b_it, b) = frames
        k = min(1.0, (now - b_it["start"]) / XF)
        k = k * k * (3 - 2 * k)
        im = Image.blend(a, b, k)
        main = b_it if k > 0.5 else a_it
    else:
        main, im = frames[0]
    for line in captions:
        if line[0]["at"] - 0.12 <= now < line[-1]["till"]:
            subtitle(im, line, now, caption_y(main))
            break
    enc.stdin.write(im.tobytes())
    if i % 300 == 0:
        print(f"  frame {i}/{n}")
enc.stdin.close()
enc.wait()


# ---------- audio ----------

def load_mp3(key):
    raw = subprocess.run([FF, "-loglevel", "error", "-i", str(VOICE / f"{key}.mp3"), "-f", "f32le", "-ac", "1", "-ar", str(SR), "-"], capture_output=True, check=True).stdout
    return np.frombuffer(raw, dtype=np.float32)


N = int((TOTAL + 0.5) * SR)
voice = np.zeros(N, np.float32)
for key, at in cues:
    clip = load_mp3(key)
    s = int(at * SR)
    e = min(N, s + len(clip))
    voice[s:e] += clip[: e - s] * (0.9 if key == "command" else 1.0)


def note_hz(name):
    names = {"C": 0, "D": 2, "E": 4, "F": 5, "G": 7, "A": 9, "B": 11}
    return 440 * 2 ** ((names[name[0]] + 12 * (int(name[-1]) + 1) - 69) / 12)


def music(total):
    """A warm, quiet pad with a soft plucked arpeggio and sub bass (generated, royalty-free)."""
    n = int(total * SR)
    tt = np.arange(n) / SR
    out = np.zeros(n, np.float32)
    beat = 60 / 92
    chords = [["C3", "E3", "G3", "B3", "D4"], ["A2", "C3", "E3", "G3", "B3"], ["F2", "A2", "C3", "E3", "G3"], ["G2", "B2", "D3", "E3", "A3"]]
    span = beat * 8
    rng = np.random.default_rng(7)
    for ci in range(int(total / span) + 1):
        chord = chords[ci % 4]
        s0 = ci * span
        a, b = int(max(0, s0 - 0.6) * SR), min(n, int((s0 + span + 1.2) * SR))
        if a >= n:
            break
        seg = tt[a:b] - s0
        env = np.clip((seg + 0.6) / 1.2, 0, 1) * np.clip((span + 1.2 - seg) / 1.4, 0, 1)
        for nm in chord:
            f = note_hz(nm)
            for det in (-0.004, 0.0, 0.004):
                ph = rng.uniform(0, 6.28)
                out[a:b] += (0.028 * env * (np.sin(2 * np.pi * f * (1 + det) * seg + ph) + 0.25 * np.sin(4 * np.pi * f * (1 + det) * seg + ph))).astype(np.float32)
        root = note_hz(chord[0][0] + "1")
        out[a:b] += (0.07 * env * np.sin(2 * np.pi * root * seg)).astype(np.float32)
        for k in range(8):
            ts = s0 + k * beat
            if ts >= total:
                break
            f = note_hz(chord[[0, 2, 4, 2, 1, 3, 4, 3][k]][0] + str(int(chord[[0, 2, 4, 2, 1, 3, 4, 3][k]][-1]) + 2))
            a2, b2 = int(ts * SR), min(n, int((ts + 1.2) * SR))
            sg = tt[a2:b2] - ts
            out[a2:b2] += (0.035 * np.exp(-sg * 4.5) * (np.sin(2 * np.pi * f * sg) + 0.3 * np.sin(4 * np.pi * f * sg)) * np.clip(sg / 0.005, 0, 1)).astype(np.float32)
    # intro whoosh and soft impact as the logo lands, a swell at the end
    a, b = int(0.2 * SR), int(1.25 * SR)
    noise = rng.standard_normal(b - a).astype(np.float32)
    sm = np.zeros_like(noise); acc = 0.0
    for i in range(len(noise)):
        k = 0.02 + 0.25 * (i / len(noise)) ** 2
        acc += k * (noise[i] - acc); sm[i] = acc
    out[a:b] += 0.25 * sm * np.sin(np.linspace(0, np.pi, b - a)) ** 2
    a = int(1.15 * SR); sg = tt[a:a + SR] - 1.15
    out[a:a + SR] += (0.22 * np.exp(-sg * 5) * np.sin(2 * np.pi * 52 * sg)).astype(np.float32)
    fade = np.clip((total - tt) / 2.5, 0, 1) * np.clip(tt / 0.4, 0, 1)
    return out * fade


# speech at a steady level (~-18 dBFS RMS while talking), music well under it
spoken = np.abs(voice) > 0.003
voice *= 0.125 / max(1e-4, float(np.sqrt(np.mean(voice[spoken] ** 2))))
bed = music(N / SR)
bed *= 0.035 / max(1e-4, float(np.sqrt(np.mean(bed ** 2))))
# duck the music under speech
envv = np.abs(voice)
win = int(0.05 * SR)
envv = np.convolve(envv, np.ones(win) / win, mode="same")
talking = (envv > 0.01).astype(np.float32)
smooth = np.zeros_like(talking); g = 0.0
att, rel = 1 - math.exp(-1 / (0.08 * SR)), 1 - math.exp(-1 / (0.5 * SR))
for i in range(0, len(talking), 64):
    target = talking[i]
    g += (target - g) * (1 - (1 - (att if target > g else rel)) ** 64)
    smooth[i:i + 64] = g
mix = voice + bed * (1.0 - 0.6 * smooth)
mix /= max(1.0, float(np.max(np.abs(mix))) / 0.95)
wav = DEST.with_suffix(".wav")
with wave.open(str(wav), "wb") as w:
    w.setnchannels(1); w.setsampwidth(2); w.setframerate(SR)
    w.writeframes((mix * 32767).astype(np.int16).tobytes())

subprocess.run([FF, "-y", "-loglevel", "error", "-i", str(silent), "-i", str(wav), "-c:v", "copy", "-c:a", "aac", "-b:a", "160k", "-shortest", "-movflags", "+faststart", str(DEST)], check=True)
silent.unlink(); wav.unlink()
print("wrote", DEST, f"{DEST.stat().st_size / 1e6:.1f} MB")
