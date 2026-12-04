# The demo video

`apps/web/public/demo/tandem-demo.mp4` is made from the real app by these scripts, so it
can be remade whenever the app changes. Nothing is mocked except the microphone and the
webcams. The voice command's words are shown on screen and sent to the real AI. The
cameras are drawn avatars.

| Step | Script | Makes |
|---|---|---|
| 1. Narration | `voice.py` | One mp3 per scene, with word timings, using Microsoft's neural voices via `edge-tts`. The text is in `script.json`. |
| 2. Webcams | `camera.py` | Animated avatar feeds for the call scene. |
| 3. Recordings | `scenes.mjs` (+ `rec.mjs`) | Playwright drives Chrome against the live site like a person would. The frames are a 1080p screencast. Each scene's marks say where to cut, speed up and line up the voice. |
| 4. Titles | `scenes.mjs titles` (+ `titles.html`, `card.html`) | The intro, the outro and a "main feature" card per feature (its text is in `script.json`). Rendered frame by frame, so they can't stutter. |
| 5. Edit | `build.py` | Cuts and timing, the cards on the beat of the music, transitions, side-by-side and phone layouts, word-by-word subtitles, the mix and an H.264 MP4. |

The music is "Your Breath" by Eugenio Mininni, from
[Mixkit](https://mixkit.co/free-stock-music/corporate-music/), under the Mixkit Stock Music
Free License (free for web videos, no credit needed). The track is not kept in the repo:
download it (`https://assets.mixkit.co/music/634/634.mp3`) to `$DEMO_OUT\music\track.mp3`.

```powershell
cd apps/e2e
$env:DEMO_OUT = "$env:TEMP\tandem-demo"     # recordings are large; keep them out of the repo
python demo/voice.py $env:DEMO_OUT
python demo/camera.py "$env:DEMO_OUT\cam"
node demo/scenes.mjs titles build together ai voice studio call history phone
python demo/build.py $env:DEMO_OUT ..\web\public\demo\tandem-demo.mp4
```

Record with the computer otherwise idle: a busy machine makes Chrome paint fewer frames.
`$env:DEMO_RANGE = "20:45"` makes `build.py` render just those seconds, silent, for a
quick look. `sheet.py` makes a contact sheet of a recording, the quickest way to check a take.

Needs Chrome, Python 3 with `edge-tts`, `Pillow`, `numpy` and `imageio-ffmpeg`, and the
hosted AI turned on at `DEMO_BASE` (default: the Singapore deployment).
