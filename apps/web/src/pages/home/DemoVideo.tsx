import { motion } from "motion/react";
import { useEffect, useRef, useState } from "react";

/** The product video (made by apps/e2e/demo from the real app). Streamed, never preloaded. */
export const DEMO_SRC = "/demo/tandem-demo.mp4";
export const DEMO_POSTER = "/demo/tandem-demo.jpg";
export const DEMO_LENGTH = "1:38";

function PlayGlyph({ className = "" }: { className?: string }) {
  return (
    <svg viewBox="0 0 24 24" className={className} aria-hidden="true">
      <path d="M8 5.5v13a1 1 0 0 0 1.5.86l10.4-6.5a1 1 0 0 0 0-1.72L9.5 4.64A1 1 0 0 0 8 5.5z" fill="currentColor" />
    </svg>
  );
}

/** "See it in action": the demo on the page, a poster until someone presses play. */
export function DemoVideo() {
  const video = useRef<HTMLVideoElement>(null);
  const [started, setStarted] = useState(false);
  const play = (): void => {
    setStarted(true);
    void video.current?.play();
  };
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
        initial={{ opacity: 0, y: 40, scale: 0.97 }}
        whileInView={{ opacity: 1, y: 0, scale: 1 }}
        viewport={{ once: true, margin: "-80px" }}
        transition={{ duration: 1, ease: [0.16, 1, 0.3, 1] }}
        className="relative mt-12 overflow-hidden rounded-[28px] border border-white/10 bg-black shadow-[0_40px_120px_rgba(47,99,255,0.25)]"
      >
        <video
          ref={video}
          className="block aspect-video w-full"
          src={DEMO_SRC}
          poster={DEMO_POSTER}
          preload="none"
          playsInline
          controls={started}
          onPlay={() => setStarted(true)}
        />
        {!started && (
          <button type="button" onClick={play} aria-label={`Play the demo video (${DEMO_LENGTH}, with sound and subtitles)`} className="group absolute inset-0 grid place-items-center bg-gradient-to-t from-black/55 via-black/5 to-transparent">
            <span className="grid h-20 w-20 place-items-center rounded-full bg-white text-[#05060a] shadow-[0_0_80px_rgba(122,162,255,0.65)] transition-transform duration-300 group-hover:scale-110 sm:h-24 sm:w-24">
              <PlayGlyph className="ml-1 h-8 w-8 sm:h-10 sm:w-10" />
            </span>
            <span className="absolute bottom-5 left-5 rounded-full bg-black/55 px-4 py-2 text-[13px] font-semibold text-white backdrop-blur-md sm:bottom-7 sm:left-7">
              Watch the demo · {DEMO_LENGTH} · sound &amp; subtitles
            </span>
          </button>
        )}
      </motion.div>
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
    <div role="dialog" aria-modal="true" aria-label="Tandem demo video" onClick={onClose} className="fixed inset-0 z-[100] grid place-items-center bg-black/85 p-3 backdrop-blur-md sm:p-8">
      <motion.video
        initial={{ opacity: 0, scale: 0.94 }}
        animate={{ opacity: 1, scale: 1 }}
        transition={{ duration: 0.45, ease: [0.16, 1, 0.3, 1] }}
        onClick={(e) => e.stopPropagation()}
        className="max-h-[88vh] w-full max-w-6xl rounded-2xl bg-black shadow-[0_40px_140px_rgba(47,99,255,0.35)]"
        src={DEMO_SRC}
        poster={DEMO_POSTER}
        autoPlay
        controls
        playsInline
      />
      <button type="button" onClick={onClose} aria-label="Close the video" className="absolute right-4 top-4 grid h-11 w-11 place-items-center rounded-full bg-white/10 text-[20px] text-white hover:bg-white/20">
        ✕
      </button>
    </div>
  );
}

export { PlayGlyph };
