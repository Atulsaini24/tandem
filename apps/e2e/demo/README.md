# The demo video

`apps/web/public/demo/tandem-demo.mp4` is made from the real app by these scripts, so it
can be remade whenever the app changes. Nothing is mocked except the microphone and the
webcams. The voice command's words are shown on screen and sent to the real AI. The
cameras are drawn avatars.

| Step | Script | Makes |
|---|---|---|
| 1. Narration | `voice.py` | One mp3 per scene, with word timings, using Microsoft's neural voices via `edge-tts`. The text is in `script.json`. |
| 2. Webcams | `camera.py` | Animated avatar feeds for the call scene. |
| 3. Recordings | `scenes.mjs` (+ `rec.mjs`, `titles.html`) | Playwright drives Chrome against the live site like a person would. The frames are a 1080p screencast. Each scene's marks say where to cut, speed up and line up the voice. |
| 4. Edit | `build.py` | Cuts and timing, side-by-side and phone layouts, chapter titles, word-by-word subtitles, crossfades, music, the mix and an H.264 MP4. |

```powershell
cd apps/e2e
$env:DEMO_OUT = "$env:TEMP\tandem-demo"     # recordings are large; keep them out of the repo
python demo/voice.py $env:DEMO_OUT
python demo/camera.py "$env:DEMO_OUT\cam"
node demo/scenes.mjs titles build together ai voice studio call history phone
python demo/build.py $env:DEMO_OUT ..\web\public\demo\tandem-demo.mp4
```

Needs Chrome, Python 3 with `edge-tts`, `Pillow`, `numpy` and `imageio-ffmpeg`, and the
hosted AI turned on at `DEMO_BASE` (default: the Singapore deployment). `sheet.py` makes a
contact sheet of a recording, which is the quickest way to check a take.
