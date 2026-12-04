"""Narration: one mp3 per scene plus word timings (for subtitles), via edge-tts."""
import asyncio, json, sys, pathlib, subprocess
import edge_tts, imageio_ffmpeg

FF = imageio_ffmpeg.get_ffmpeg_exe()
out = pathlib.Path(sys.argv[1]) / "voice"; out.mkdir(parents=True, exist_ok=True)
spec = json.loads(pathlib.Path(__file__).with_name("script.json").read_text(encoding="utf8"))

def duration(path):
    r = subprocess.run([FF, "-i", str(path)], capture_output=True, text=True)
    t = r.stderr.split("Duration: ")[1].split(",")[0]; h, m, s = t.split(":")
    return int(h) * 3600 + int(m) * 60 + float(s)

async def speak(key, text, voice, rate):
    if (out / f"{key}.json").exists() and json.loads((out / f"{key}.json").read_text(encoding="utf8"))["text"] == text:
        return print(f"{key:8s} (kept)")
    for attempt in range(12):
        try:
            return await speak_once(key, text, voice, rate)
        except edge_tts.exceptions.NoAudioReceived:
            print(f"  retry {key} ({attempt + 1})"); await asyncio.sleep(3 + attempt * 3)
    raise SystemExit(f"no audio for {key}")

async def speak_once(key, text, voice, rate):
    words, audio = [], bytearray()
    async for chunk in edge_tts.Communicate(text, voice, rate=rate, boundary="WordBoundary").stream():
        if chunk["type"] == "audio": audio += chunk["data"]
        elif chunk["type"] == "WordBoundary":
            words.append({"text": chunk["text"], "start": chunk["offset"] / 1e7, "end": (chunk["offset"] + chunk["duration"]) / 1e7})
    mp3 = out / f"{key}.mp3"; mp3.write_bytes(audio)
    info = {"id": key, "text": text, "words": words, "duration": duration(mp3)}
    (out / f"{key}.json").write_text(json.dumps(info, indent=1), encoding="utf8")
    print(f"{key:8s} {info['duration']:5.2f}s  {len(words)} words")

async def main():
    for s in spec["scenes"]:
        await speak(s["id"], s["text"], spec["voice"], spec["rate"])
    c = spec["command"]; await speak("command", c["text"], c["voice"], "+0%")

asyncio.run(main())
