"""Friendly fake webcam feeds (an illustrated person, gently moving) for the call scene."""
import math, pathlib, subprocess, sys
from PIL import Image, ImageDraw, ImageFilter, ImageFont
import imageio_ffmpeg

FF = imageio_ffmpeg.get_ffmpeg_exe()
out = pathlib.Path(sys.argv[1]); out.mkdir(parents=True, exist_ok=True)
W, H, FPS, SECS = 640, 480, 15, 12
PEOPLE = {
    "aditi": dict(bg=((46, 92, 255), (123, 85, 231)), skin=(198, 140, 105), hair=(38, 26, 22), shirt=(255, 206, 84), long_hair=True),
    "rahul": dict(bg=((239, 107, 58), (221, 79, 120)), skin=(170, 115, 80), hair=(25, 20, 18), shirt=(30, 143, 90), long_hair=False),
}

def frame(p, i):
    t = i / FPS
    img = Image.new("RGB", (W, H))
    d = ImageDraw.Draw(img)
    (r0, g0, b0), (r1, g1, b1) = p["bg"]
    shift = 0.5 + 0.5 * math.sin(t * 0.6)
    for y in range(H):
        k = y / H * 0.7 + shift * 0.3
        d.line([(0, y), (W, y)], fill=(int(r0 + (r1 - r0) * k), int(g0 + (g1 - g0) * k), int(b0 + (b1 - b0) * k)))
    # a soft room light
    glow = Image.new("L", (W, H), 0); ImageDraw.Draw(glow).ellipse([W * 0.55, -H * 0.4, W * 1.4, H * 0.5], fill=90)
    img.paste((255, 255, 255), mask=glow.filter(ImageFilter.GaussianBlur(60)))
    d = ImageDraw.Draw(img)
    bob = math.sin(t * 2.1) * 4
    tilt = math.sin(t * 0.9) * 6
    cx, cy = W / 2 + tilt, H * 0.43 + bob
    d.ellipse([cx - 150, H * 0.76 + bob, cx + 150, H * 1.35 + bob], fill=p["shirt"])  # shoulders
    if p["long_hair"]:
        d.rounded_rectangle([cx - 92, cy - 85, cx + 92, cy + 120], radius=70, fill=p["hair"])
    d.rectangle([cx - 26, cy + 60, cx + 26, H * 0.8 + bob], fill=p["skin"])  # neck
    d.ellipse([cx - 78, cy - 90, cx + 78, cy + 92], fill=p["skin"])  # face
    d.chord([cx - 84, cy - 98, cx + 84, cy + 40], 180, 360, fill=p["hair"])  # hair top
    blink = (t % 3.7) < 0.12
    for ex in (-30, 30):
        if blink: d.line([cx + ex - 9, cy + 5, cx + ex + 9, cy + 5], fill=(40, 30, 30), width=3)
        else: d.ellipse([cx + ex - 7, cy - 3, cx + ex + 7, cy + 11], fill=(40, 30, 30))
    talk = abs(math.sin(t * 7.0)) * (0.5 + 0.5 * math.sin(t * 1.3))
    d.chord([cx - 22, cy + 30, cx + 22, cy + 46 + talk * 14], 0, 180, fill=(120, 50, 50))  # smile / talking
    return img

for name, p in PEOPLE.items():
    raw = out / f"{name}.raw"
    with open(raw, "wb") as f:
        for i in range(FPS * SECS):
            f.write(frame(p, i).tobytes())
    subprocess.run([FF, "-y", "-loglevel", "error", "-f", "rawvideo", "-pix_fmt", "rgb24", "-s", f"{W}x{H}", "-r", str(FPS), "-i", str(raw), "-pix_fmt", "yuv420p", str(out / f"{name}.y4m")], check=True)
    raw.unlink()
    frame(p, 20).save(out / f"{name}.png")
    print(name, (out / f"{name}.y4m").stat().st_size // 1_000_000, "MB")
