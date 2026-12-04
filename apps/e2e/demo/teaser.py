"""
A vertical (9:16) teaser for stories and reels, cut from the same edit as the main video:
the cold-open hook, eight quick feature shots on the beat, then the logo.

  python demo/teaser.py <DEMO_OUT> <output.mp4>

Each shot is the main edit's 16:9 frame in a rounded card over a blurred, enlarged copy of
itself, with a big title above. Sound: the music's busiest stretch, the hook line and a whoosh
on every cut.
"""
import pathlib, subprocess, sys, wave
import numpy as np
import cv2
from PIL import Image, ImageDraw

sys.path.insert(0, str(pathlib.Path(__file__).parent))
from edit import FF, FPS, SR, Encoder, brand_bg, clamp, ease_out, font, from_pil, load_audio, over, round_mask, smooth  # noqa: E402
import build  # noqa: E402

VW, VH = 1080, 1920
SHOT = 2.0  # four beats
CARD_W = 1020
CARD_Y = 600  # top of the card
TIGHT = 1350  # single-window shots keep the middle 1350 px of the frame (a 5:4 card); split screens stay 16:9
# (scene, moment, seconds after it, title); two-laptop scenes are shown whole
SHOTS = [("ai", "create", -0.3, "AI builds the plan"), ("collab", "focus", -0.4, "Edit together, live"), ("offline", "offline", -0.3, "Wi-Fi drops?"),
         ("offline", "merged", -0.6, "Merged. Nothing lost."), ("voice", "voiced", -1.0, "Just say it"), ("studio", "deck", 0.6, "Decks, dashboards & 3D"),
         ("call", "connected", 0.6, "Call your team"), ("history", "restore", -0.6, "Bring back any version")]

_rng = np.random.default_rng(3)
GRAIN = [_rng.normal(0, 4.0, (VH // 2, VW // 2)).astype(np.float32) for _ in range(6)]


def title_sprite(text, size=86):
    f = font("segoeuib.ttf", size)
    tw = ImageDraw.Draw(Image.new("RGB", (1, 1))).textlength(text, font=f)
    im = Image.new("RGBA", (int(tw) + 40, size + 60), (0, 0, 0, 0))
    ImageDraw.Draw(im).text((20, 20), text, font=f, fill=(255, 255, 255))
    return from_pil(im)


def end_card():
    im = Image.fromarray(brand_bg(VW, VH, 0.6))
    d = ImageDraw.Draw(im)
    cx, cy = VW / 2, 830
    d.rounded_rectangle([cx - 250, cy - 70, cx - 160, cy + 20], radius=24, fill=(47, 99, 255))
    d.rounded_rectangle([cx - 205, cy - 25, cx - 115, cy + 65], radius=24, fill=(239, 107, 58))
    d.text((cx - 90, cy), "Tandem", font=font("segoeuib.ttf", 150), fill=(255, 255, 255), anchor="lm")
    d.text((cx, cy + 190), "Think together.", font=font("georgia.ttf", 64), fill=(225, 230, 245), anchor="mm")
    d.text((cx, cy + 270), "Even offline.", font=font("georgiai.ttf", 64), fill=(160, 180, 255), anchor="mm")
    d.rounded_rectangle([cx - 330, 1420, cx + 330, 1520], radius=50, fill=(255, 255, 255))
    d.text((cx, 1470), "tandem-sg.onrender.com", font=font("seguisb.ttf", 44), fill=(10, 12, 20), anchor="mm")
    return np.asarray(im)


def vertical(frame, title=None, t_title=0.0, push=0.0, tight=False):
    """The frame as a rounded card over a blurred copy of itself."""
    bg = cv2.resize(frame, (VH * 16 // 9 // 4, VH // 4), interpolation=cv2.INTER_AREA)
    bg = cv2.GaussianBlur(bg, (0, 0), 9)
    bg = cv2.resize(bg, (VH * 16 // 9, VH), interpolation=cv2.INTER_LINEAR)
    x0 = (bg.shape[1] - VW) // 2
    out = (bg[:, x0:x0 + VW].astype(np.float32) * 0.3).astype(np.uint8)
    if tight:
        a = (frame.shape[1] - TIGHT) // 2
        frame = frame[:, a:a + TIGHT]
    card_h = round(CARD_W * frame.shape[0] / frame.shape[1])
    z = 1 + push
    cw, ch = int(CARD_W * z), int(card_h * z)
    card = cv2.resize(frame, (cw, ch), interpolation=cv2.INTER_AREA)
    mask = round_mask(cw, ch, 30).astype(np.float32) / 255
    x, y = (VW - cw) // 2, CARD_Y + (card_h - ch) // 2
    sx0, sy0 = max(0, -x), max(0, -y)
    region = out[y + sy0:y + ch, x + sx0:x + cw]
    c, m = card[sy0:sy0 + region.shape[0], sx0:sx0 + region.shape[1]], mask[sy0:sy0 + region.shape[0], sx0:sx0 + region.shape[1]]
    out[y + sy0:y + ch, x + sx0:x + cw] = cv2.blendLinear(c, region, m, 1 - m)
    if title is not None:
        k = ease_out(t_title / 0.35)
        over(out, title, (VW - title.shape[1]) / 2, CARD_Y - 200 + 40 * (1 - k), clamp(t_title / 0.25))
    return out


def finish(img, t):
    g = cv2.resize(GRAIN[int(t * FPS) % len(GRAIN)], (VW, VH))
    return np.clip(img.astype(np.float32) + g[..., None], 0, 255).astype(np.uint8)


def main():
    out, dest = pathlib.Path(sys.argv[1]), pathlib.Path(sys.argv[2])
    film = build.Film(out)
    hook = film.cold["dur"]
    shots = []
    for sid, key, d, text in SHOTS:
        sc = film.scenes[sid]
        shots.append((sc, sc.time_of(key) + d, title_sprite(text)))
    total = hook + SHOT * len(shots) + 3.0
    hook_title = title_sprite("Meet Tandem", 96)
    end = end_card()
    tmp = dest.with_suffix(".video.mp4")
    enc = Encoder(tmp, VW, VH, crf=21)
    for i in range(int(total * FPS)):
        now = i / FPS
        if now < hook:
            img, _ = film.at(now)
            img, _ = film.kinetic_at(img, now)
            v = vertical(img, hook_title, now - 0.2, 0.02 * now / hook)
        elif now < hook + SHOT * len(shots):
            k = int((now - hook) / SHOT)
            u = now - hook - k * SHOT
            sc, l0, title = shots[k]
            v = vertical(sc.frame(clamp(l0 + u, 0, sc.dur)), title, u, 0.05 * smooth(u / SHOT), tight=sc.layout == "full")
            if u * FPS < 2.5:
                v = cv2.addWeighted(v, 1 - 0.35 * (1 - u * FPS / 2.5), np.full_like(v, 255), 0.35 * (1 - u * FPS / 2.5), 0)
        else:
            u = now - hook - SHOT * len(shots)
            v = end.copy()
            if u < 0.3:
                v = cv2.addWeighted(v, smooth(u / 0.3), np.zeros_like(v), 1 - smooth(u / 0.3), 0)
        enc.write(finish(v, now))
    enc.close()
    cuts = [hook + k * SHOT for k in range(len(shots) + 1)]

    # sound: the busy part of the track lined up so the cuts land on its beats
    n = int((total + 0.3) * SR)
    music = film.music
    start = film.phase + round((28.0 + hook - film.phase) / film.beat) * film.beat - hook
    bed = music[int(start * SR): int(start * SR) + n].copy()
    bed = np.pad(bed, ((0, n - len(bed)), (0, 0)))
    tt = np.arange(n) / SR
    bed *= (np.clip(tt / 0.2, 0, 1) * np.clip((total - tt) / 1.5, 0, 1))[:, None]
    bed *= 0.16 / max(1e-4, float(np.sqrt(np.mean(bed ** 2))))
    voice = np.zeros(n, np.float32)
    clip = load_audio(out / "voice" / "hook.mp3")
    s = int(0.3 * SR)
    voice[s:s + len(clip)] += clip[: n - s]
    voice *= 0.14 / max(1e-4, float(np.sqrt(np.mean(voice[np.abs(voice) > 0.003] ** 2))))
    fx = np.zeros(n, np.float32)
    whoosh, hit = load_audio(out / "sfx" / "whoosh.mp3"), load_audio(out / "sfx" / "logo_hit.mp3")
    for at, snd, vol in [(c - 0.12, whoosh, 0.25) for c in cuts[:-1]] + [(cuts[-1], hit, 0.4)]:
        a = int(at * SR)
        e = min(n, a + len(snd))
        fx[a:e] += snd[: e - a] / max(1e-4, float(np.abs(snd).max())) * vol
    talking = np.convolve(np.abs(voice), np.ones(2400) / 2400, mode="same") > 0.01
    duck = np.convolve(talking.astype(np.float32), np.ones(9600) / 9600, mode="same")
    mixd = bed * (1 - 0.6 * duck)[:, None] + (voice + fx)[:, None]
    mixd /= max(1.0, float(np.abs(mixd).max()) / 0.95)
    wav = dest.with_suffix(".wav")
    with wave.open(str(wav), "wb") as w:
        w.setnchannels(2)
        w.setsampwidth(2)
        w.setframerate(SR)
        w.writeframes((mixd * 32767).astype(np.int16).tobytes())
    master = dest.with_suffix(".master.mp4")
    subprocess.run([FF, "-y", "-loglevel", "error", "-i", str(tmp), "-i", str(wav), "-c:v", "copy", "-c:a", "aac", "-b:a", "160k", "-shortest", str(master)], check=True)
    build.deliver(master, dest, kbps=3000)  # the grain makes a constant-quality file ~35 MB
    for f in (tmp, wav, master):
        f.unlink()
    print(f"wrote {dest} ({total:.1f}s, {dest.stat().st_size / 1e6:.1f} MB)")


if __name__ == "__main__":
    main()
