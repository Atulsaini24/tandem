"""
The demo video's graphics engine, shared by build.py (the film) and teaser.py (the vertical cut).

A scene is drawn on a "stage": the recorded app sits in a floating browser window (or two,
side by side, or a phone) over the brand backdrop, gently tilted in 3D. A spring-smoothed
camera pushes in on whatever the cursor is doing, with motion blur when it moves fast. The
cursor, its clicks and the effects are drawn here from the recording's logs, so they stay
smooth whatever the capture's frame rate was. Everything works on RGB numpy arrays.
"""
import bisect, json, math, pathlib, subprocess
import numpy as np
import cv2
from PIL import Image, ImageDraw, ImageFilter, ImageFont
import imageio_ffmpeg

FF = imageio_ffmpeg.get_ffmpeg_exe()
HERE = pathlib.Path(__file__).parent
SCRIPT = json.loads((HERE / "script.json").read_text(encoding="utf8"))
W, H, FPS, SR = 1920, 1080, 30, 48000
DISSOLVE = 0.5  # a cut inside a scene (a page load, a long wait) becomes a dissolve this long
FONT = "C:/Windows/Fonts/"


def font(name, size):
    return ImageFont.truetype(FONT + name, size)


def clamp(x, a=0.0, b=1.0):
    return max(a, min(b, x))


def smooth(x):
    x = clamp(x)
    return x * x * (3 - 2 * x)


def ease_out(x):
    return 1 - (1 - clamp(x)) ** 3


def ease_in(x):
    return clamp(x) ** 3


def bump(x):
    """0 → 1 → 0 over x in [0, 1]."""
    return math.sin(math.pi * clamp(x))


# ---------- images ----------

def imread(path):
    im = cv2.imread(str(path), cv2.IMREAD_UNCHANGED)
    if im.ndim == 2:
        return cv2.cvtColor(im, cv2.COLOR_GRAY2RGB)
    return cv2.cvtColor(im, cv2.COLOR_BGRA2RGBA if im.shape[2] == 4 else cv2.COLOR_BGR2RGB)


def from_pil(im):
    return np.asarray(im.convert("RGBA" if im.mode in ("RGBA", "LA", "P") else "RGB")).copy()


def mix(a, b, k):
    if k <= 0:
        return a
    if k >= 1:
        return b
    return cv2.addWeighted(a, 1 - k, b, k, 0)


def over(dst, src, x=0, y=0, alpha=1.0):
    """Alpha-composite an RGBA image onto an RGB one, in place, at (x, y)."""
    h, w = src.shape[:2]
    x, y = int(round(x)), int(round(y))
    x0, y0, x1, y1 = max(0, x), max(0, y), min(dst.shape[1], x + w), min(dst.shape[0], y + h)
    if x0 >= x1 or y0 >= y1 or alpha <= 0:
        return dst
    s = src[y0 - y:y1 - y, x0 - x:x1 - x]
    a = s[..., 3].astype(np.float32) * (alpha / 255.0)
    d = dst[y0:y1, x0:x1]
    dst[y0:y1, x0:x1] = cv2.blendLinear(np.ascontiguousarray(s[..., :3]), d, a, 1.0 - a)
    return dst


def soft(img, r):
    """A cheap, smooth blur of radius r (done small, then scaled back up)."""
    if r < 0.3:
        return img
    h, w = img.shape[:2]
    small = cv2.resize(img, (w // 4, h // 4), interpolation=cv2.INTER_AREA)
    small = cv2.GaussianBlur(small, (0, 0), max(0.6, r / 4))
    up = cv2.resize(small, (w, h), interpolation=cv2.INTER_LINEAR)
    return up if r >= 4 else mix(img, up, r / 4)


def zoom(img, z, cx=None, cy=None):
    """Push in by z (≥ 1) on (cx, cy)."""
    if z <= 1.0005:
        return img
    h, w = img.shape[:2]
    cx = w / 2 if cx is None else cx
    cy = h / 2 if cy is None else cy
    cw, ch = w / z, h / z
    x0, y0 = clamp(cx - cw / 2, 0, w - cw), clamp(cy - ch / 2, 0, h - ch)
    m = np.float32([[z, 0, -x0 * z], [0, z, -y0 * z]])
    return cv2.warpAffine(img, m, (w, h), flags=cv2.INTER_LINEAR, borderMode=cv2.BORDER_REPLICATE)


def sharpen(img, amount=0.35):
    blur = cv2.GaussianBlur(img, (0, 0), 1.1)
    return cv2.addWeighted(img, 1 + amount, blur, -amount, 0)


def brand_bg(w=W, h=H, strength=0.55, base=(6, 7, 11)):
    """Dark backdrop with soft brand-colored glows (matches the intro)."""
    bg = Image.new("RGB", (w, h), base)
    glow = Image.new("RGB", (w, h), (0, 0, 0))
    d = ImageDraw.Draw(glow)
    sx, sy = w / 1920, h / 1080
    d.ellipse([-300 * sx, -380 * sy, 700 * sx, 520 * sy], fill=(47, 99, 255))
    d.ellipse([1300 * sx, 600 * sy, 2250 * sx, 1450 * sy], fill=(239, 107, 58))
    d.ellipse([700 * sx, 520 * sy, 1250 * sx, 1100 * sy], fill=(123, 85, 231))
    glow = glow.filter(ImageFilter.GaussianBlur(160 * sx))
    return from_pil(Image.blend(bg, glow, strength))


BG = brand_bg()
BLACK = np.zeros((H, W, 3), np.uint8)
VEIL = brand_bg(strength=0.32, base=(4, 5, 10))
BG_LOW = brand_bg(1200, 676)  # the stage backdrop, a little bigger than the screen so it can drift


# ---------- timing ----------

def pieces_for(t0, t1, speeds, fit=1.0):
    """Map raw [t0,t1] → output time: played pieces (at a speed), dissolves across cuts, and jump
    cuts through long waits whose middle doesn't change (a spinner, "Thinking…"): a cross-fade
    there would only double-expose the before and after."""
    cuts = sorted([(sp[0], sp[1], sp[2], len(sp) > 3 and sp[3]) for sp in speeds if sp[1] > t0 and sp[0] < t1])
    out, cur, o = [], t0, 0.0

    def play(a, b, rate):
        nonlocal o
        d = (b - a) / rate
        out.append((a, b, o, o + d, "play"))
        o += d

    for a, b, f, jump in cuts:
        a, b = max(a, t0), min(b, t1)
        if a > cur:
            play(cur, a, fit)
        if jump and f == 0:  # dropped outright
            pass
        elif jump and f >= 3:  # a bit of the wait, then straight to its end
            h = min((b - a) / 2.5, max(DISSOLVE, (b - a) / f / fit) / 2 * fit)
            play(a, a + h, fit)
            play(b - h, b, fit)
        elif f == 0 or f >= 3:  # racing through a wait looks jumpy: dissolve across it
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
        if raw_t < ra:  # inside a stretch that was cut out: the cut
            return oa
        if raw_t <= rb:
            return oa + (ob - oa) * ((raw_t - ra) / (rb - ra) if rb > ra else 0)
    return pieces[-1][3] if raw_t > pieces[-1][1] else 0.0


def raw_at(pieces, out_t):
    """The recording's time shown at out_t, or None inside a dissolve."""
    for ra, rb, oa, ob, mode in pieces:
        if out_t < ob:
            if mode == "dissolve":
                return None
            return ra + (rb - ra) * ((out_t - oa) / (ob - oa) if ob > oa else 1)
    return pieces[-1][1] + (out_t - pieces[-1][3])  # past the end: the recording runs on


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
        # past the last piece the recording runs on in real time rather than freezing
        return self.interp(self.pieces[-1][1] + (out_t - self.pieces[-1][3]))

    def load(self, i):
        if i not in self.cache:
            if len(self.cache) > 10:
                self.cache.pop(next(iter(self.cache)))
            self.cache[i] = imread(self.folder / self.frames[i]["file"])
        return self.cache[i]

    def image(self, samples):
        (i, _), *rest = samples
        im = self.load(i)
        if rest:
            j, w = rest[0]
            im = mix(im, self.load(j), w)
        return im


def activity(folder):
    """Where the picture changes in a recording: per frame, the box (in frame px) around the
    biggest patch of changed pixels, or None. The camera uses it to look at what's happening
    when nobody is clicking (a transcript filling in, notes arriving). Cached next to the frames."""
    cache = folder / "activity.json"
    info = json.loads((folder / "frames.json").read_text())
    if cache.exists():
        got = json.loads(cache.read_text())
        if got.get("n") == len(info["frames"]):
            return got
    sw, sh = 320, 180
    prev, boxes, size = None, [], None
    kernel = np.ones((5, 5), np.uint8)
    for f in info["frames"]:
        im = cv2.imread(str(folder / f["file"]), cv2.IMREAD_GRAYSCALE)
        size = size or (im.shape[1], im.shape[0])
        small = cv2.resize(im, (sw, sh), interpolation=cv2.INTER_AREA)
        box = None
        if prev is not None:
            mask = (cv2.absdiff(small, prev) > 10).astype(np.uint8)
            mask = cv2.morphologyEx(mask, cv2.MORPH_OPEN, np.ones((2, 2), np.uint8))
            if mask.sum() >= 12:  # a blinking caret or a spinner is not news
                n, lab, stats, _ = cv2.connectedComponentsWithStats(cv2.dilate(mask, kernel))
                k = 1 + int(np.argmax(stats[1:, cv2.CC_STAT_AREA]))
                x, y, w, h = stats[k, :4]
                fx, fy = size[0] / sw, size[1] / sh
                box = [round(x * fx), round(y * fy), round((x + w) * fx), round((y + h) * fy)]
        boxes.append(box)
        prev = small
    got = {"n": len(info["frames"]), "size": size, "t": [f["t"] for f in info["frames"]], "box": boxes}
    cache.write_text(json.dumps(got))
    return got


def load_audio(path, channels=1):
    raw = subprocess.run([FF, "-loglevel", "error", "-i", str(path), "-f", "f32le", "-ac", str(channels), "-ar", str(SR), "-"], capture_output=True, check=True).stdout
    a = np.frombuffer(raw, dtype=np.float32)
    return a.reshape(-1, channels) if channels > 1 else a


# ---------- sprites ----------

def _arrow(size):
    """The cursor: a dark arrow with a white outline and a soft shadow, `size` px tall."""
    k = 4
    s = size / 26 * k
    pts = [(3, 2), (3, 21), (8.2, 16.4), (11.6, 24), (15, 22.5), (11.7, 15), (19, 15)]
    pad = int(8 * s)
    big = Image.new("RGBA", (int(26 * s) + pad * 2, int(26 * s) + pad * 2), (0, 0, 0, 0))
    shadow = Image.new("RGBA", big.size, (0, 0, 0, 0))
    poly = [(pad + x * s, pad + y * s) for x, y in pts]
    ImageDraw.Draw(shadow).polygon([(x + 1.5 * s, y + 2.5 * s) for x, y in poly], fill=(0, 0, 0, 120))
    big.alpha_composite(shadow.filter(ImageFilter.GaussianBlur(2.2 * s)))
    d = ImageDraw.Draw(big)
    d.polygon(poly, fill=(17, 18, 24, 255), outline=(255, 255, 255, 255))
    d.line(poly + [poly[0]], fill=(255, 255, 255, 255), width=max(1, int(1.7 * s)), joint="curve")
    small = big.resize((big.width // k, big.height // k), Image.LANCZOS)
    return from_pil(small), (pad // k + 3 * s / k, pad // k + 2 * s / k)


_ARROWS = {}


def arrow(size):
    size = int(round(size))
    if size not in _ARROWS:
        _ARROWS[size] = _arrow(size)
    return _ARROWS[size]


def _glow_ring(r, color, width=6):
    """A ring with a soft glow, as RGBA."""
    pad = int(r * 0.6) + 20
    n = 2 * (r + pad)
    layer = np.zeros((n, n, 4), np.uint8)
    cv2.circle(layer, (n // 2, n // 2), r, (*color, 255), width, cv2.LINE_AA)
    glow = cv2.GaussianBlur(layer, (0, 0), width * 1.6)
    out = np.maximum(layer, (glow.astype(np.float32) * 1.4).clip(0, 255).astype(np.uint8))
    return out


def wifi_icon(size, off=True):
    """A Wi-Fi badge: arcs on a dark disc, slashed in red when off, green-ringed when back."""
    k = 4
    n = size * k
    im = Image.new("RGBA", (n, n), (0, 0, 0, 0))
    glow = Image.new("RGBA", (n, n), (0, 0, 0, 0))
    color = (239, 68, 68) if off else (34, 197, 94)
    ImageDraw.Draw(glow).ellipse([n * 0.08, n * 0.08, n * 0.92, n * 0.92], fill=(*color, 170))
    im.alpha_composite(glow.filter(ImageFilter.GaussianBlur(n * 0.06)))
    d = ImageDraw.Draw(im)
    d.ellipse([n * 0.14, n * 0.14, n * 0.86, n * 0.86], fill=(16, 18, 26, 240), outline=(*color, 255), width=int(n * 0.02))
    cx, cy = n / 2, n * 0.6
    for i, r in enumerate((0.27, 0.19, 0.11)):
        rr = n * r
        d.arc([cx - rr, cy - rr, cx + rr, cy + rr], 225, 315, fill=(255, 255, 255, 255 if not off else 230), width=int(n * 0.035))
    d.ellipse([cx - n * 0.03, cy - n * 0.03, cx + n * 0.03, cy + n * 0.03], fill=(255, 255, 255, 255))
    if off:
        d.line([n * 0.3, n * 0.3, n * 0.7, n * 0.7], fill=(16, 18, 26, 255), width=int(n * 0.075))
        d.line([n * 0.3, n * 0.3, n * 0.7, n * 0.7], fill=(*color, 255), width=int(n * 0.04))
    return from_pil(im.resize((size, size), Image.LANCZOS))


def label_pill(text, size=30, grad=True):
    """A dark pill with bold text (the callouts and counters)."""
    f = font("seguisb.ttf", size)
    tw = ImageDraw.Draw(Image.new("RGB", (1, 1))).textlength(text, font=f)
    w, h, pad = int(tw + size * 1.4), int(size * 1.9), 30
    im = Image.new("RGBA", (w + pad * 2, h + pad * 2), (0, 0, 0, 0))
    sh = Image.new("RGBA", im.size, (0, 0, 0, 0))
    ImageDraw.Draw(sh).rounded_rectangle([pad, pad + 8, pad + w, pad + h + 8], radius=h // 2, fill=(0, 0, 0, 140))
    im.alpha_composite(sh.filter(ImageFilter.GaussianBlur(12)))
    d = ImageDraw.Draw(im)
    if grad:
        g = Image.new("RGBA", (w, h))
        gd = ImageDraw.Draw(g)
        for x in range(w):
            k = x / max(1, w - 1)
            gd.line([(x, 0), (x, h)], fill=(int(47 + (123 - 47) * k), int(99 + (85 - 99) * k), int(255 + (231 - 255) * k), 245))
        m = Image.new("L", (w, h), 0)
        ImageDraw.Draw(m).rounded_rectangle([0, 0, w - 1, h - 1], radius=h // 2, fill=255)
        im.paste(g, (pad, pad), m)
    else:
        d.rounded_rectangle([pad, pad, pad + w, pad + h], radius=h // 2, fill=(17, 19, 28, 240), outline=(255, 255, 255, 60))
    d.text((pad + w / 2, pad + h / 2), text, font=f, fill=(255, 255, 255, 255), anchor="mm")
    return from_pil(im)


# ---------- the stage: windows, tilt, camera ----------

def titlebar(width, label, accent=None, scale=1.0):
    """Browser chrome: traffic lights and an address pill (with whose laptop it is, if split)."""
    tb = int(46 * scale)
    k = 3
    im = Image.new("RGBA", (width * k, tb * k), (24, 26, 34, 255))
    d = ImageDraw.Draw(im)
    for y in range(tb * k):
        v = int(30 - 8 * y / (tb * k))
        d.line([(0, y), (width * k, y)], fill=(v, v + 2, v + 9, 255))
    for i, c in enumerate([(255, 95, 86), (255, 189, 46), (39, 201, 63)]):
        x = (22 + i * 22) * scale * k
        r = 6.5 * scale * k
        d.ellipse([x - r, tb * k / 2 - r, x + r, tb * k / 2 + r], fill=(*c, 255))
    f = font("seguisb.ttf", int(19 * scale * k))
    tw = d.textlength(label, font=f)
    pw = tw + (70 if accent else 54) * scale * k
    px0 = width * k / 2 - pw / 2
    d.rounded_rectangle([px0, tb * k * 0.18, px0 + pw, tb * k * 0.82], radius=tb * k * 0.32, fill=(12, 13, 19, 255))
    if accent:
        r = 6 * scale * k
        cx = px0 + 24 * scale * k
        d.ellipse([cx - r, tb * k / 2 - r, cx + r, tb * k / 2 + r], fill=(*accent, 255))
    else:  # a padlock
        lx = px0 + 22 * scale * k
        ly = tb * k / 2
        u = scale * k
        d.rounded_rectangle([lx - 6 * u, ly - 2 * u, lx + 6 * u, ly + 7 * u], radius=2 * u, fill=(160, 168, 186, 255))
        d.arc([lx - 4.5 * u, ly - 9 * u, lx + 4.5 * u, ly + 2 * u], 180, 360, fill=(160, 168, 186, 255), width=int(2 * u))
    d.text((px0 + (40 if accent else 36) * scale * k, tb * k / 2), label, font=f, fill=(205, 211, 226, 255), anchor="lm")
    return from_pil(im.resize((width, tb), Image.LANCZOS))


def round_mask(w, h, r):
    m = Image.new("L", (w * 2, h * 2), 0)
    ImageDraw.Draw(m).rounded_rectangle([0, 0, w * 2 - 1, h * 2 - 1], radius=r * 2, fill=255)
    return np.asarray(m.resize((w, h), Image.LANCZOS))


class Window:
    """A browser window on the stage: where it sits, how big, and how it tilts."""

    def __init__(self, content_w, content_h, label, accent=None, center=(W / 2, H / 2 + 8), scale=0.86, tilt=(0.0, 0.0), chrome=1.0):
        self.cw, self.ch = content_w, content_h
        self.bar = titlebar(content_w, label, accent, chrome)
        self.tb = self.bar.shape[0]
        self.w, self.h = content_w, content_h + self.tb
        self.mask = round_mask(self.w, self.h, int(22 * chrome))
        self.center, self.scale, self.tilt = center, scale, tilt
        sw, sh = self.w // 4 + 40, self.h // 4 + 40  # the soft shadow, drawn small
        sm = np.zeros((sh, sw), np.uint8)
        cv2.rectangle(sm, (20, 20), (sw - 20, sh - 20), 255, -1)
        self.shadow = cv2.GaussianBlur(sm, (0, 0), 9)

    def to_stage(self, x, y):
        """Content px → stage px (ignoring the tilt): where the camera should look."""
        cx, cy = self.center
        return cx + (x - self.w / 2) * self.scale, cy + (y + self.tb - self.h / 2) * self.scale

    def quad(self, t, cam, settle):
        """The window's corners on screen: 3D-tilted (less so as the camera pushes in), then the camera."""
        rx0, ry0 = self.tilt
        k = 1 - settle
        rx = math.radians((rx0 + 1.2 * math.sin(t * 0.37 + 1.0)) * k)
        ry = math.radians((ry0 + 2.2 * math.sin(t * 0.23)) * k)
        f = 2600.0
        pts = []
        for x, y in ((0, 0), (self.w, 0), (self.w, self.h), (0, self.h)):
            X, Y, Z = (x - self.w / 2) * self.scale, (y - self.h / 2) * self.scale, 0.0
            Y, Z = Y * math.cos(rx) - Z * math.sin(rx), Y * math.sin(rx) + Z * math.cos(rx)
            X, Z = X * math.cos(ry) + Z * math.sin(ry), -X * math.sin(ry) + Z * math.cos(ry)
            px, py = self.center[0] + f * X / (f + Z), self.center[1] + f * Y / (f + Z)
            z, cx, cy = cam
            pts.append(((px - cx) * z + W / 2, (py - cy) * z + H / 2))
        return np.float32(pts)


def draw_stage(windows, contents, t, cam, settle=0.0, sharp=True):
    """One frame: backdrop, shadows, then each window (content + chrome) warped into place."""
    z, cx, cy = cam
    # backdrop (BG_LOW covers the stage plus 12.5% each side): drifts slowly, follows the camera
    sx = BG_LOW.shape[1] / (W * 1.25)
    dx, dy = 40 * math.sin(t * 0.11), 25 * math.cos(t * 0.09)
    ox = (cx - W / (2 * z) + W * 0.125 + dx) * z
    oy = (cy - H / (2 * z) + H * 0.125 + dy) * z
    m = np.float32([[z / sx, 0, -ox], [0, z / sx, -oy]])
    out = cv2.warpAffine(BG_LOW, m, (W, H), flags=cv2.INTER_LINEAR, borderMode=cv2.BORDER_REFLECT)
    for win, content in zip(windows, contents):
        q = win.quad(t, cam, settle)
        # a soft shadow under the window
        sh, sw = win.shadow.shape
        src = np.float32([[20, 20], [sw - 20, 20], [sw - 20, sh - 20], [20, sh - 20]])
        hs = cv2.getPerspectiveTransform(src, q + np.float32([0, 26 * z * win.scale]))
        a = cv2.warpPerspective(win.shadow, hs, (W, H), flags=cv2.INTER_LINEAR).astype(np.float32) * (0.55 / 255)
        out = cv2.blendLinear(BLACK, out, a, 1 - a)
        # window: chrome on top of the content, prescaled when it will be shown smaller than native
        img = np.empty((win.h, win.w, 4), np.uint8)
        img[: win.tb, :, :3] = win.bar[..., :3]
        if content.shape[:2] != (win.h - win.tb, win.w):  # screencasts can come out a pixel short
            content = cv2.resize(content, (win.w, win.h - win.tb), interpolation=cv2.INTER_LINEAR)
        img[win.tb:, :, :3] = content
        img[..., 3] = win.mask
        eff = abs(q[1][0] - q[0][0]) / win.w
        pre = 1.0
        if eff < 0.97:
            pre = max(0.25, eff)
            img = cv2.resize(img, (int(win.w * pre), int(win.h * pre)), interpolation=cv2.INTER_AREA)
        src = np.float32([[0, 0], [win.w * pre, 0], [win.w * pre, win.h * pre], [0, win.h * pre]])
        hw = cv2.getPerspectiveTransform(src, q)
        warped = cv2.warpPerspective(img, hw, (W, H), flags=cv2.INTER_LINEAR, borderMode=cv2.BORDER_CONSTANT, borderValue=(0, 0, 0, 0))
        a = warped[..., 3].astype(np.float32) / 255
        out = cv2.blendLinear(np.ascontiguousarray(warped[..., :3]), out, a, 1 - a)
        if sharp and eff > 1.03:
            out = sharpen(out, min(0.5, (eff - 1) * 1.2))
    return out


def spring(targets, omega, dt=1 / FPS):
    """Critically damped spring through a list of targets (one per frame)."""
    x, v = targets[0], 0.0
    out = []
    for tgt in targets:
        a = omega * omega * (tgt - x) - 2 * omega * v
        v += a * dt
        x += v * dt
        out.append(x)
    return np.array(out)


# ---------- cursor, ripples, effects (drawn on a window's content, in its pixels) ----------

class Pointer:
    """A person's cursor, from the input log: smoothed position, clicks, idle fade."""

    def __init__(self, log, dpr, touch=False, size=37):
        self.moves = [(e["t"], e["x"] * dpr, e["y"] * dpr) for e in log if e["k"] in ("move", "down", "up")]
        self.mt = [m[0] for m in self.moves]
        self.downs = [e["t"] for e in log if e["k"] == "down"]
        self.touch, self.size = touch, size

    def pos(self, raw):
        if not self.moves:
            return None
        i = bisect.bisect_right(self.mt, raw) - 1
        if i < 0:
            return self.moves[0][1:]
        if i + 1 >= len(self.moves):
            return self.moves[-1][1:]
        (t0, x0, y0), (t1, x1, y1) = self.moves[i], self.moves[i + 1]
        k = clamp((raw - t0) / (t1 - t0)) if t1 > t0 else 1
        return x0 + (x1 - x0) * k, y0 + (y1 - y0) * k

    def smooth_pos(self, raw):
        ps = [self.pos(raw + d) for d in (-0.03, -0.015, 0, 0.015, 0.03)]
        if ps[2] is None:
            return None
        return sum(p[0] for p in ps) / 5, sum(p[1] for p in ps) / 5

    def visible(self, raw):
        if not self.moves or raw < self.mt[0] - 0.2:
            return 0.0
        i = bisect.bisect_right(self.mt, raw) - 1
        last = self.mt[max(0, i)]
        nxt = self.mt[i + 1] if i + 1 < len(self.mt) else None
        idle = raw - last
        a = 1 - smooth((idle - 2.2) / 0.35)
        if nxt is not None and nxt - raw < 0.25:
            a = max(a, 1 - (nxt - raw) / 0.25)
        return clamp(a)

    def draw(self, img, raw, fade=1.0):
        if raw is None:
            return
        p = self.smooth_pos(raw)
        a = self.visible(raw) * fade
        if p is None:
            return
        # click ripples
        for d in self.downs:
            age = raw - d
            if 0 <= age < 0.5:
                r = int(10 + 44 * ease_out(age / 0.5))
                ov = img.copy()
                cv2.circle(ov, (int(p[0]), int(p[1])), r, (111, 149, 255), 3, cv2.LINE_AA)
                cv2.addWeighted(ov, 0.85 * (1 - age / 0.5) * max(a, 0.6), img, 1 - 0.85 * (1 - age / 0.5) * max(a, 0.6), 0, dst=img)
        if a <= 0.01:
            return
        squish = 1.0
        for d in self.downs:
            if 0 <= raw - d < 0.22:
                squish = 1 - 0.2 * bump((raw - d) / 0.22)
        if self.touch:
            r = int(26 * squish)
            ov = img.copy()
            cv2.circle(ov, (int(p[0]), int(p[1])), r, (40, 42, 52), -1, cv2.LINE_AA)
            cv2.circle(ov, (int(p[0]), int(p[1])), r, (255, 255, 255), 3, cv2.LINE_AA)
            cv2.addWeighted(ov, 0.5 * a, img, 1 - 0.5 * a, 0, dst=img)
            return
        spr, (hx, hy) = arrow(self.size * squish)
        over(img, spr, p[0] - hx, p[1] - hy, a)


class Particles:
    """Glowing particles: from a source rect to a target rect along gentle curves."""

    def __init__(self, src, dst, n=70, seed=1, color=(140, 170, 255)):
        rng = np.random.default_rng(seed)
        self.p = []
        for _ in range(n):
            a = (src["x"] + rng.uniform(0, src["width"]), src["y"] + rng.uniform(0, src["height"]))
            b = (dst["x"] + rng.uniform(0, dst["width"]), dst["y"] + rng.uniform(0, dst["height"]))
            mid = ((a[0] + b[0]) / 2 + rng.uniform(-260, 260), (a[1] + b[1]) / 2 + rng.uniform(-220, 120))
            self.p.append((a, mid, b, rng.uniform(0, 0.45), rng.uniform(0.55, 0.95), rng.uniform(2.2, 5.0), rng.random() < 0.3))
        self.color = color

    def draw(self, img, t, dpr=1.0):
        """t: seconds since they set off."""
        layer = np.zeros((img.shape[0] // 2, img.shape[1] // 2, 3), np.uint8)
        any_ = False
        for a, m, b, delay, dur, size, warm in self.p:
            k = (t - delay) / dur
            if not 0 <= k <= 1:
                continue
            any_ = True
            e = smooth(k)
            x = (1 - e) ** 2 * a[0] + 2 * (1 - e) * e * m[0] + e * e * b[0]
            y = (1 - e) ** 2 * a[1] + 2 * (1 - e) * e * m[1] + e * e * b[1]
            c = (255, 180, 140) if warm else self.color
            fade = bump(k) ** 0.5
            cv2.circle(layer, (int(x * dpr / 2), int(y * dpr / 2)), int(size * dpr / 2 + 1), tuple(int(v * fade) for v in c), -1, cv2.LINE_AA)
        if not any_:
            return
        glow = cv2.GaussianBlur(layer, (0, 0), 5)
        layer = cv2.add(layer, cv2.add(glow, glow))
        up = cv2.resize(layer, (img.shape[1], img.shape[0]), interpolation=cv2.INTER_LINEAR)
        cv2.add(img, up, dst=img)


def sparkle_ring(img, rect, t, dpr=1.0, color=(255, 210, 120), seed=3):
    """A burst of sparkles around a rect's edge, t seconds in (lasts 0.9s)."""
    if not 0 <= t <= 0.9:
        return
    rng = np.random.default_rng(seed)
    x, y, w, h = (rect[k] * dpr for k in ("x", "y", "width", "height"))
    layer = np.zeros((img.shape[0] // 2, img.shape[1] // 2, 3), np.uint8)
    for _ in range(46):
        side = rng.integers(4)
        u = rng.random()
        px, py = [(x + u * w, y), (x + w, y + u * h), (x + u * w, y + h), (x, y + u * h)][side]
        nx, ny = [(0, -1), (1, 0), (0, 1), (-1, 0)][side]
        dist = ease_out(t / 0.9) * rng.uniform(20, 90) * dpr
        fade = (1 - t / 0.9) ** 1.5
        c = tuple(int(v * fade) for v in (color if rng.random() < 0.6 else (160, 190, 255)))
        cv2.circle(layer, (int((px + nx * dist) / 2), int((py + ny * dist) / 2)), int(rng.uniform(1.5, 3.5) * dpr), c, -1, cv2.LINE_AA)
    glow = cv2.GaussianBlur(layer, (0, 0), 4)
    layer = cv2.add(layer, cv2.add(glow, glow))
    cv2.add(img, cv2.resize(layer, (img.shape[1], img.shape[0])), dst=img)


def glow_pulse(img, rect, t, dpr=1.0, color=(111, 149, 255), dur=0.9, pad=14):
    """A glowing outline that swells and fades around a rect."""
    if not 0 <= t <= dur:
        return
    x, y, w, h = (rect[k] * dpr for k in ("x", "y", "width", "height"))
    grow = ease_out(t / dur) * 18 * dpr + pad * dpr
    layer = np.zeros_like(img)
    cv2.rectangle(layer, (int(x - grow), int(y - grow)), (int(x + w + grow), int(y + h + grow)), color, max(2, int(4 * dpr)), cv2.LINE_AA)
    layer = cv2.add(layer, cv2.GaussianBlur(layer, (0, 0), 8 * dpr))
    cv2.addWeighted(img, 1, layer, (1 - t / dur) * 1.2, 0, dst=img)


def hand_circle(img, rect, t, dpr=1.0, color=(255, 122, 69), dur=0.55, seed=5):
    """A hand-drawn loop that draws itself around a rect."""
    if t < 0:
        return
    rng = np.random.default_rng(seed)
    x, y, w, h = (rect[k] * dpr for k in ("x", "y", "width", "height"))
    cx, cy, rx, ry = x + w / 2, y + h / 2, w / 2 + 26 * dpr, h / 2 + 22 * dpr
    n = 90
    k = ease_out(t / dur)
    pts = []
    for i in range(int(n * 1.12 * k) + 1):
        a = -2.2 + 2 * math.pi * i / n
        wob = 1 + 0.035 * math.sin(i * 0.31 + 1) + rng.uniform(-0.006, 0.006)
        pts.append((cx + rx * wob * math.cos(a), cy + ry * wob * math.sin(a) * (1 + 0.04 * i / n)))
    if len(pts) > 1:
        cv2.polylines(img, [np.int32(pts)], False, color, max(3, int(5 * dpr)), cv2.LINE_AA)


def glitch(img, t, seed=0, strength=1.0):
    """Digital glitch: color channels split and slices of the picture shoved sideways."""
    if strength <= 0:
        return img
    rng = np.random.default_rng(seed + int(t * 60))
    h, w = img.shape[:2]
    s = int(10 * strength)
    out = img.copy()
    out[..., 0] = np.roll(img[..., 0], s, axis=1)
    out[..., 2] = np.roll(img[..., 2], -s, axis=1)
    for _ in range(int(7 * strength)):
        y0 = rng.integers(0, h - 40)
        hh = rng.integers(8, 60)
        out[y0:y0 + hh] = np.roll(out[y0:y0 + hh], rng.integers(-60, 60) * strength, axis=1)
    return out


def tint_edges(img, color, amount):
    """A colored vignette (the red pulse when the Wi-Fi drops)."""
    if amount <= 0:
        return img
    h, w = img.shape[:2]
    key = (h, w)
    if key not in _EDGES:
        yy, xx = np.mgrid[0:h, 0:w]
        d = np.sqrt(((xx - w / 2) / (w / 2)) ** 2 + ((yy - h / 2) / (h / 2)) ** 2)
        _EDGES[key] = np.clip((d - 0.55) / 0.6, 0, 1).astype(np.float32)
    a = _EDGES[key] * amount
    col = np.empty_like(img)
    col[:] = color
    return cv2.blendLinear(col, img, a, 1 - a)


_EDGES = {}


# ---------- finishing: grain, vignette, light leaks ----------

_rng = np.random.default_rng(11)
GRAIN = [(_rng.normal(0, 4.0, (H // 2, W // 2))).astype(np.float32) for _ in range(6)]
yy, xx = np.mgrid[0:H, 0:W]
VIGNETTE = (1 - 0.22 * np.clip(np.sqrt(((xx - W / 2) / (W * 0.62)) ** 2 + ((yy - H / 2) / (H * 0.62)) ** 2) - 0.45, 0, 1) ** 1.6).astype(np.float32)
del yy, xx


def leak_sprite():
    im = Image.new("RGB", (480, 270), (0, 0, 0))
    d = ImageDraw.Draw(im)
    d.ellipse([-60, -40, 260, 220], fill=(255, 120, 60))
    d.ellipse([140, 30, 420, 260], fill=(255, 70, 140))
    d.ellipse([280, -60, 520, 160], fill=(90, 120, 255))
    return np.asarray(im.filter(ImageFilter.GaussianBlur(55)))


LEAK = leak_sprite()


def finish(img, t, leak=0.0):
    """Film finish: a warm light leak (when asked), vignette and fine grain."""
    if leak > 0.01:
        h, w = img.shape[:2]
        x = int((t * 400) % 600) - 300
        m = np.float32([[w / 480 * 1.4, 0, x - w * 0.2], [0, h / 270 * 1.4, -h * 0.2]])
        lk = cv2.warpAffine(LEAK, m, (w, h), flags=cv2.INTER_LINEAR, borderMode=cv2.BORDER_REFLECT)
        img = cv2.add(img, (lk.astype(np.float32) * (0.2 * leak)).astype(np.uint8))
    g = cv2.resize(GRAIN[int(t * FPS) % len(GRAIN)], (W, H), interpolation=cv2.INTER_LINEAR)
    f = img.astype(np.float32) * VIGNETTE[..., None] + g[..., None]
    return np.clip(f, 0, 255).astype(np.uint8)


# ---------- subtitles ----------

f_sub = font("seguisb.ttf", 40)
f_sub_big = font("segoeuib.ttf", 46)
KEYWORDS = {"tandem", "live", "offline", "magic", "ai", "voice", "merges", "everything", "dashboards", "3d", "video", "version", "phone", "app", "together", "plan", "free"}


def caption_lines(info, offset):
    """Narration words (with the script's punctuation) grouped into short lines, timed absolutely."""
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


def subtitle(img, words, now, y):
    """One line of captions. The word being said pops; key words glow in brand blue."""
    if not words:
        return
    a = clamp(min((now - (words[0]["at"] - 0.12)) / 0.15, (words[-1]["till"] - now) / 0.15))
    if a <= 0:
        return
    probe = ImageDraw.Draw(Image.new("RGB", (1, 1)))
    space = probe.textlength(" ", font=f_sub) + 4  # room for a popped word
    widths = [probe.textlength(w["show"], font=f_sub) for w in words]
    tw = sum(widths) + space * (len(words) - 1)
    bw, bh = int(tw + 60), 76
    layer = Image.new("RGBA", (bw, bh + 20), (0, 0, 0, 0))
    d = ImageDraw.Draw(layer)
    d.rounded_rectangle([0, 10, bw - 1, bh + 9], radius=20, fill=(10, 12, 20, int(190 * a)))
    x = 30
    for w, ww in zip(words, widths):
        said = now >= w["at"] - 0.04
        key = w["show"].strip(".,?!…'\"").lower() in KEYWORDS
        pop = bump((now - (w["at"] - 0.04)) / 0.26) if said else 0
        color = (143, 176, 255) if key and said else (255, 255, 255)
        alpha = int((255 if said else 120) * a)
        if pop > 0.05:
            s = 1 + 0.1 * pop
            fs = font("seguisb.ttf", int(40 * s))
            d.text((x + ww / 2, 10 + bh / 2 - 3 * pop), w["show"], font=fs, fill=(*color, alpha), anchor="mm")
        else:
            d.text((x + ww / 2, 10 + bh / 2), w["show"], font=f_sub, fill=(*color, alpha), anchor="mm")
        x += ww + space
    over(img, from_pil(layer), W / 2 - bw / 2, y - bh / 2 - 10)


# ---------- output ----------

class Encoder:
    def __init__(self, path, w=W, h=H, crf=20):
        self.p = subprocess.Popen([FF, "-y", "-loglevel", "error", "-f", "rawvideo", "-pix_fmt", "rgb24", "-s", f"{w}x{h}", "-r", str(FPS), "-i", "-",
                                   "-c:v", "libx264", "-preset", "medium", "-crf", str(crf), "-pix_fmt", "yuv420p", "-tune", "film", "-g", "60", str(path)], stdin=subprocess.PIPE)

    def write(self, img):
        self.p.stdin.write(np.ascontiguousarray(img).tobytes())

    def close(self):
        self.p.stdin.close()
        self.p.wait()
