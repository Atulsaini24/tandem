import { motion, useInView, useReducedMotion } from "motion/react";
import { useEffect, useRef, useState } from "react";

/**
 * The product video (made by apps/e2e/demo from the real app). Streamed, never preloaded:
 * a 1080p MP4 and a smaller WebM for big screens, a 720p MP4 for phones and slow or
 * data-saving connections. English subtitles are in the picture; Hindi is a track.
 */
const BASE = "/demo/tandem-demo";
/**
 * The video files themselves (MP4/WebM, ~120 MB) live on a CDN bucket, not in git:
 * VITE_DEMO_MEDIA_URL (apps/web/.env.production). The poster, subtitles and chapters are
 * small and stay here, same-origin. Without the variable, videos come from /demo too.
 */
const MEDIA = `${((import.meta.env.VITE_DEMO_MEDIA_URL as string | undefined) ?? "").replace(/\/$/, "") || "/demo"}/tandem-demo`;
export const DEMO_SRC = `${MEDIA}.mp4`;
export const DEMO_POSTER = `${BASE}.jpg`;
export const DEMO_LOOP = `${MEDIA}-loop.mp4`;
export const DEMO_TEASER = DEMO_SRC.replace(/tandem-demo\.mp4$/, "tandem-teaser.mp4");
export const DEMO_LENGTH = "2:09";

type Chapter = { title: string; t: number };
type Connection = { saveData?: boolean; effectiveType?: string };

/** Phones and slow or data-saving connections get the 720p copy. */
function wantsSmall(): boolean {
  const c = (navigator as Navigator & { connection?: Connection }).connection;
  return window.matchMedia("(max-width: 820px)").matches || Boolean(c?.saveData) || /2g|3g/.test(c?.effectiveType ?? "");
}

function savingData(): boolean {
  return Boolean((navigator as Navigator & { connection?: Connection }).connection?.saveData);
}

function Sources() {
  const [small] = useState(wantsSmall);
  return small ? (
    <source src={`${MEDIA}-720.mp4`} type="video/mp4" />
  ) : (
    <>
      <source src={`${MEDIA}.webm`} type="video/webm" />
      <source src={DEMO_SRC} type="video/mp4" />
    </>
  );
}

function HindiTrack() {
  return <track kind="subtitles" srcLang="hi" label="हिन्दी (Hindi)" src={`${BASE}.hi.vtt`} />;
}

const clock = (t: number): string => `${Math.floor(t / 60)}:${String(Math.floor(t % 60)).padStart(2, "0")}`;

function PlayGlyph({ className = "" }: { className?: string }) {
  return (
    <svg viewBox="0 0 24 24" className={className} aria-hidden="true">
      <path d="M8 5.5v13a1 1 0 0 0 1.5.86l10.4-6.5a1 1 0 0 0 0-1.72L9.5 4.64A1 1 0 0 0 8 5.5z" fill="currentColor" />
    </svg>
  );
}

/** The chapter list the video's editor wrote next to it. */
function useChapters(): Chapter[] {
  const [chapters, setChapters] = useState<Chapter[]>([]);
  useEffect(() => {
    let live = true;
    fetch(`${BASE}.chapters.json`)
      .then((r) => (r.ok ? (r.json() as Promise<Chapter[]>) : []))
      .then((c) => live && setChapters(c))
      .catch(() => undefined);
    return () => {
      live = false;
    };
  }, []);
  return chapters;
}

/** "See it in action": the demo on the page. Until someone presses play, a silent loop of the best moments runs in its place. */
export function DemoVideo() {
  const video = useRef<HTMLVideoElement>(null);
  const frame = useRef<HTMLDivElement>(null);
  const near = useInView(frame, { once: true, margin: "200px" });
  const still = useReducedMotion();
  const [started, setStarted] = useState(false);
  const [now, setNow] = useState(0);
  const chapters = useChapters();
  const [loop] = useState(() => !savingData());
  const play = (at?: number): void => {
    setStarted(true);
    const v = video.current;
    if (!v) return;
    if (at !== undefined) v.currentTime = at;
    void v.play();
  };
  const current = chapters.reduce((k, c, i) => (now + 0.05 >= c.t ? i : k), -1);
  return (
    <section id="demo" className="relative mx-auto max-w-6xl px-5 py-28 sm:px-8">
      <div className="pointer-events-none absolute inset-x-0 top-24 -z-10 mx-auto h-[60%] max-w-4xl rounded-full bg-gradient-to-r from-[#2f63ff]/25 via-[#7b55e7]/20 to-[#ff8a5b]/20 blur-[120px]" />
      <motion.div initial={{ opacity: 0, y: 30 }} whileInView={{ opacity: 1, y: 0 }} viewport={{ once: true }} transition={{ duration: 0.9, ease: [0.16, 1, 0.3, 1] }} className="mx-auto max-w-3xl text-center">
        <p className="text-[12px] font-bold uppercase tracking-[0.16em] text-[#9fb8ff]">See it in action</p>
        <h2 className="mt-4 font-display text-[clamp(40px,5.5vw,76px)] leading-[0.95] text-white">
          One short video. <em className="bg-gradient-to-r from-[#9fb8ff] to-[#ffb08f] bg-clip-text text-transparent">Every feature.</em>
        </h2>
        <p className="mx-auto mt-5 max-w-2xl text-[16px] leading-relaxed text-white/60">
          Build a board, work on it together live, keep going offline, let the AI and your voice do the busywork, then present it, call your team and travel back in time.
        </p>
      </motion.div>
      <motion.div
        ref={frame}
        initial={{ opacity: 0, y: 40, scale: 0.97 }}
        whileInView={{ opacity: 1, y: 0, scale: 1 }}
        viewport={{ once: true, margin: "-80px" }}
        transition={{ duration: 1, ease: [0.16, 1, 0.3, 1] }}
        className="relative mt-12 overflow-hidden rounded-[28px] border border-white/10 bg-black shadow-[0_40px_120px_rgba(47,99,255,0.25)]"
      >
        <video
          ref={video}
          className="block aspect-video w-full"
          poster={DEMO_POSTER}
          preload="none"
          playsInline
          controls={started}
          onPlay={() => setStarted(true)}
          onTimeUpdate={(e) => setNow(e.currentTarget.currentTime)}
        >
          <Sources />
          <HindiTrack />
        </video>
        {!started && (
          <button type="button" onClick={() => play()} aria-label={`Play the demo video (${DEMO_LENGTH}, with sound and subtitles)`} className="group absolute inset-0 grid place-items-center overflow-hidden">
            {loop && !still && near && (
              <video className="absolute inset-0 h-full w-full object-cover" src={DEMO_LOOP} poster={DEMO_POSTER} muted autoPlay loop playsInline aria-hidden="true" tabIndex={-1} />
            )}
            <span className="absolute inset-0 bg-gradient-to-t from-black/60 via-black/10 to-black/5" />
            <span className="relative grid h-20 w-20 place-items-center rounded-full bg-white text-[#05060a] shadow-[0_0_80px_rgba(122,162,255,0.65)] transition-transform duration-300 group-hover:scale-110 sm:h-24 sm:w-24">
              <PlayGlyph className="ml-1 h-8 w-8 sm:h-10 sm:w-10" />
            </span>
            <span className="absolute bottom-5 left-5 rounded-full bg-black/55 px-4 py-2 text-[13px] font-semibold text-white backdrop-blur-md sm:bottom-7 sm:left-7">
              Watch the demo · {DEMO_LENGTH} · sound &amp; subtitles
            </span>
          </button>
        )}
      </motion.div>
      {chapters.length > 0 && (
        <nav aria-label="Chapters" className="-mx-5 mt-5 flex snap-x gap-2 overflow-x-auto px-5 pb-2 sm:mx-0 sm:flex-wrap sm:justify-center sm:overflow-visible sm:px-0">
          {chapters.map((c, i) => (
            <button
              key={c.t}
              type="button"
              onClick={() => play(c.t)}
              aria-current={started && i === current ? "true" : undefined}
              className={`flex shrink-0 snap-start items-center gap-2 rounded-full border px-3.5 py-2 text-[13px] font-medium transition-colors ${
                started && i === current ? "border-[#7aa2ff]/60 bg-[#2f63ff]/25 text-white" : "border-white/10 bg-white/[0.04] text-white/65 hover:border-white/25 hover:text-white"
              }`}
            >
              <span className="tabular-nums text-white/40">{clock(c.t)}</span>
              {c.title}
            </button>
          ))}
        </nav>
      )}
      <p className="mt-3 text-center text-[13px] text-white/45">
        Sharing it?{" "}
        <a href={DEMO_TEASER} target="_blank" rel="noreferrer" className="font-semibold text-[#9fb8ff] underline-offset-4 hover:underline">
          Watch the 24-second vertical cut
        </a>
      </p>
    </section>
  );
}

/** Full-screen player, opened from the hero. Esc, the ✕ or a click outside closes it. */
export function DemoLightbox({ open, onClose }: { open: boolean; onClose: () => void }) {
  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent): void => {
      if (e.key === "Escape") onClose();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [open, onClose]);
  if (!open) return null;
  return (
    <div role="dialog" aria-modal="true" aria-label="Tandem demo video" onClick={onClose} className="fixed inset-0 z-[100] grid place-items-center bg-[#05060a]/95 p-3 sm:p-8">
      <motion.video
        initial={{ opacity: 0, scale: 0.94 }}
        animate={{ opacity: 1, scale: 1 }}
        transition={{ duration: 0.45, ease: [0.16, 1, 0.3, 1] }}
        onClick={(e) => e.stopPropagation()}
        className="max-h-[88vh] w-full max-w-6xl rounded-2xl bg-black shadow-[0_40px_140px_rgba(47,99,255,0.35)]"
        poster={DEMO_POSTER}
        autoPlay
        controls
        playsInline
      >
        <Sources />
        <HindiTrack />
      </motion.video>
      <button type="button" onClick={onClose} aria-label="Close the video" className="absolute right-4 top-4 grid h-11 w-11 place-items-center rounded-full bg-white/10 text-[20px] text-white hover:bg-white/20">
        ✕
      </button>
    </div>
  );
}

export { PlayGlyph };
