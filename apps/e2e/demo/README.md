# The demo video

`apps/web/public/demo/tandem-demo.mp4` is made from the real app by these scripts, so it
can be remade whenever the app changes. Nothing is mocked except the microphone and the
webcams. The voice command's words are shown on screen and sent to the real AI. The
cameras are drawn avatars.

The video files are written to `apps/web/public/demo/` but are **not committed** (they're
gitignored). After a rebuild, upload `tandem-demo.mp4`, `tandem-demo-720.mp4`,
`tandem-demo-loop.mp4` and `tandem-teaser.mp4` to Cloudinary under the same names (replacing
the old ones); the site loads them from there (`MEDIA_HOST` in `DemoVideo.tsx`). The
poster, Hindi subtitles and chapters are small and are committed. The WebM copy is no
longer used.

| Step | Script | Makes |
|---|---|---|
| 1. Narration | `voice.py` | One mp3 per scene, with word timings, using Microsoft's neural voices via `edge-tts`. The text is in `script.json`. |
| 2. Webcams | `camera.py` | Animated avatar feeds for the call scene. |
| 3. Recordings | `scenes.mjs` (+ `rec.mjs`) | Playwright drives Chrome against the live site like a person would. The frames are a 1080p screencast. Each scene's marks say where to cut, speed up and line up the voice. Every mouse move, click and key press is logged, and so is where things are on screen at the key moments (`fx`), so the editor can draw over them. |
| 4. Titles | `scenes.mjs titles` (+ `titles.html`, `card.html`, `kinetic.html`) | The intro, the outro, a "main feature" card per feature, the punchlines that slam in on the narrator's words and the recap labels (all text in `script.json`). Rendered frame by frame, so they can't stutter. |
| 5. Edit | `build.py` (+ `edit.py`) | The cold open, the cuts and timing, the cards on the beat, the recap montage, the transitions (logo wipe, a dive into a note, a whip pan) and the mix. Each scene plays in a floating browser window. A camera follows the clicks and typing, and between them frames whatever is changing on screen, with a slow push all the way through so the picture never sits dead still. It moves with motion blur when it moves fast. Long waits with nothing happening become jump cuts. The cursor is drawn by the editor from the log, smoothed, and squishes on a click. Effects mark the key moments: the Wi-Fi glitch, the reconnect beam, the AI's particles, the "Built in" counter. Subtitles pop word by word. A light film grain finishes it. |
| 6. Teaser | `teaser.py` | A 24-second vertical (9:16) cut for stories and reels. |

The grain makes a constant-quality encode huge (about 240 MB), so `build.py` renders a master
first and cuts the 1080p MP4 from it in two passes at 2.4 Mbps (about 42 MB). It also writes,
next to the video: a 720p copy and a WebM for phones and slow links, a
silent loop of the best moments for the landing page, `.chapters.json` and Hindi subtitles
(`.hi.vtt`, from the `hi` lines in `script.json`).

The music is "Your Breath" by Eugenio Mininni, from
[Mixkit](https://mixkit.co/free-stock-music/corporate-music/), under the Mixkit Stock Music
Free License (free for web videos, no credit needed). The sound effects are Mixkit's free
sound effects. Neither is kept in the repo, since the licences allow them only inside a
finished video. Download the track (`https://assets.mixkit.co/music/634/634.mp3`) to
`$DEMO_OUT\music\track.mp3`, and the effects `build.py` names (click, typing, pop, pop2,
whoosh, whoosh_soft, riser, logo_hit, slam, glitch, sparkle, success) to `$DEMO_OUT\sfx\<name>.mp3`.

```powershell
cd apps/e2e
$env:DEMO_OUT = "$env:TEMP\tandem-demo"     # recordings are large; keep them out of the repo
python demo/voice.py $env:DEMO_OUT
python demo/camera.py "$env:DEMO_OUT\cam"
node demo/scenes.mjs titles build together ai voice studio call history phone
python demo/build.py $env:DEMO_OUT ..\web\public\demo\tandem-demo.mp4
python demo/teaser.py $env:DEMO_OUT ..\web\public\demo\tandem-teaser.mp4
```

Record with the computer otherwise idle: a busy machine makes Chrome paint fewer frames.
`$env:DEMO_RANGE = "20:45"` makes `build.py` render just those seconds, silent, for a
quick look. `sheet.py` makes a contact sheet of a recording, the quickest way to check a take.

Needs Chrome, Python 3 with `edge-tts`, `Pillow`, `numpy`, `opencv-python` and `imageio-ffmpeg`, and the
hosted AI turned on at `DEMO_BASE` (default: the Singapore deployment).
