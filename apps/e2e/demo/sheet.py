"""Contact sheet of a recorded session camera: python sheet.py <rec-dir> <cam> <out.png> [n]"""
import json, sys, pathlib
from PIL import Image, ImageDraw
d = pathlib.Path(sys.argv[1]); cam = sys.argv[2]; n = int(sys.argv[4]) if len(sys.argv) > 4 else 12
info = json.loads((d / cam / "frames.json").read_text()); f = info["frames"]; t0 = f[0]["t"]
sess = json.loads((d / "session.json").read_text())
cols = 4; tw = 480; first = Image.open(d / cam / f[0]["file"]); th = round(tw * first.height / first.width)
sheet = Image.new("RGB", (cols * tw, -(-n // cols) * th), "white")
for k in range(n):
    tt = t0 + k * (f[-1]["t"] - t0) / (n - 1)
    p = min(f, key=lambda x: abs(x["t"] - tt))
    im = Image.open(d / cam / p["file"]).resize((tw, th))
    ImageDraw.Draw(im).text((6, 4), f"{tt - t0:5.1f}s", fill=(255, 0, 0))
    sheet.paste(im, ((k % cols) * tw, (k // cols) * th))
sheet.save(sys.argv[3])
print({k: round(v - t0, 2) for k, v in sess["marks"].items()}, "span", round(f[-1]["t"] - t0, 1))
