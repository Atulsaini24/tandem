import { mergeText } from "@canvas/doc";
import { motion } from "motion/react";
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import type { Editor } from "../canvas/editor";
import { arrowEnds } from "../canvas/geometry";
import { displayFill, hex, labelColor } from "../canvas/theme";
import { useUiStore } from "../state/ui-store";

const LIVE_MS = 150;

/**
 * Edits a shape's text in place: a textarea laid over the shape (screen coordinates,
 * rotated with it). Text streams to collaborators as you type (every ~150ms), so they see
 * it appear live. Enter or clicking away commits, Esc puts the old text back,
 * Shift+Enter is a new line.
 */
export function LabelEditor({ editor }: { editor: Editor | null }) {
  const editing = useUiStore((s) => s.editing);
  const shape = editing && editor ? editor.scene.get(editing) : undefined;
  if (!editor || !editing || !shape) return null;
  return <EditorBox key={editing} editor={editor} id={editing} />;
}

function EditorBox({ editor, id }: { editor: Editor; id: string }) {
  const initial = useRef(editor.scene.get(id)?.label ?? "");
  const [value, setValue] = useState(() => {
    const buffered = useUiStore.getState().editBuffer;
    return buffered ? initial.current.trim() + buffered : initial.current.trim();
  });
  const ref = useRef<HTMLTextAreaElement>(null);
  const done = useRef(false);
  /** The label as the board last had it, and the last label I sent myself. */
  const seen = useRef(initial.current);
  const sent = useRef<string | undefined>(undefined);
  /** The text this box last agreed with the board on: my edits are sent as changes from it. */
  const base = useRef(initial.current);
  /** Send what's in the box as my change since `base`. */
  const sendLive = (): void => {
    const text = ref.current?.value ?? "";
    if (!text.trim() || text === base.current) return;
    sent.current = text;
    editor.setLabel(id, text, base.current);
    base.current = text;
  };
  const live = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const [, force] = useState(0);
  const caretTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  /** Tell the others where my caret is (throttled; presence is latest-wins anyway). */
  const reportCaret = (): void => {
    clearTimeout(caretTimer.current);
    caretTimer.current = setTimeout(() => {
      const node = ref.current;
      if (node && document.activeElement === node) editor.setCaret(id, node.selectionEnd ?? node.value.length);
    }, 60);
  };
  useEffect(
    () => () => {
      clearTimeout(caretTimer.current);
      editor.setCaret(id, null);
    },
    [editor, id],
  );

  useLayoutEffect(() => {
    const node = ref.current;
    node?.focus();
    if (useUiStore.getState().editBuffer) node?.setSelectionRange(node.value.length, node.value.length);
    else node?.select();
    useUiStore.getState().setEditBuffer("");
  }, []);

  useEffect(() => {
    // Sync remote FugueText edits into the open textarea without clobbering the user's cursor.
    let lastVersion = editor.scene.version;
    const timer = setInterval(() => {
      if (editor.scene.version === lastVersion) return;
      lastVersion = editor.scene.version;
      const remoteLabel = editor.scene.get(id)?.label;
      if (remoteLabel === undefined) return;
      // Only take the board's text when the text itself changed, and not to my own
      // (possibly older) live save: other changes on the board must never reset my typing.
      if (remoteLabel === seen.current) return;
      seen.current = remoteLabel;
      if (remoteLabel === sent.current) return;
      const node = ref.current;
      const prev = node?.value ?? "";
      // Keep whatever I typed but haven't sent yet: it goes on top of their text.
      const next = prev === base.current ? remoteLabel : mergeText(base.current, prev, remoteLabel);
      base.current = remoteLabel;
      if (next === prev) return;
      if (node && document.activeElement === node) {
        // Carets stay on the same letters: shift them past text inserted before them.
        const move = shiftThrough(prev, next);
        const start = move(node.selectionStart ?? prev.length);
        const end = move(node.selectionEnd ?? prev.length);
        requestAnimationFrame(() => ref.current?.setSelectionRange(start, end));
      }
      setValue(next);
    }, 100);
    return () => clearInterval(timer);
  }, [editor, id]);

  useEffect(() => {
    // Follow the shape if the camera moves while typing.
    let raf = 0;
    let last = "";
    const tick = (): void => {
      raf = requestAnimationFrame(tick);
      const v = editor.renderer.viewport;
      const key = `${v.x}|${v.y}|${v.zoom}`;
      if (key !== last) {
        last = key;
        force((n) => n + 1);
      }
    };
    raf = requestAnimationFrame(tick);
    return () => {
      cancelAnimationFrame(raf);
      clearTimeout(live.current);
    };
  }, [editor]);

  const shape = editor.scene.get(id);
  if (!shape) return null;
  const v = editor.renderer.viewport;
  const zoom = v.zoom;

  const finish = (commit: boolean): void => {
    if (done.current) return;
    done.current = true;
    clearTimeout(live.current);
    // Read the box itself: a fast Enter can arrive before React has re-rendered with the
    // last keystrokes, and `value` would then save stale (even empty) text.
    const text = ref.current?.value ?? value;
    if (commit) editor.setLabel(id, text.trim(), base.current);
    else editor.setLabel(id, initial.current.trim() ? initial.current : "");
    useUiStore.getState().setEditing(undefined);
  };

  // Where the box goes, by kind.
  let left = shape.x;
  let top = shape.y;
  let width = shape.w;
  let height = shape.h;
  let style = "rounded-[10px] border-2 border-accent bg-field p-2.5 text-[15px] font-semibold leading-[19px]";
  if (shape.kind === "text") style = "rounded-md border-2 border-dashed border-accent/60 bg-transparent p-0.5 text-[24px] font-bold leading-[30px]";
  if (shape.kind === "comment") {
    left = shape.x + 34;
    top = shape.y - 2;
    width = 260;
    height = 90;
  }
  if (shape.kind === "frame") {
    top = shape.y - 30;
    height = 26;
    width = Math.min(360, shape.w);
    style = "rounded-md border-2 border-accent bg-field px-1.5 text-[14px] font-bold leading-[18px]";
  }
  if (shape.kind === "arrow") {
    const { a, b } = arrowEnds(shape, editor.lookup);
    width = 160;
    height = 34;
    left = (a.x + b.x) / 2 - width / 2;
    top = (a.y + b.y) / 2 - height / 2;
    style = "rounded-xl border-2 border-accent bg-field px-2 py-1 text-center text-[13px] font-semibold";
  }
  const screen = editor.renderer.worldToScreen({ x: left, y: top });
  const theme = editor.renderer.theme;
  const tinted = shape.kind === "rect" || shape.kind === "ellipse" || shape.kind === "diamond";
  const colors = tinted ? { backgroundColor: hex(displayFill(shape.fill, theme)), color: hex(labelColor(displayFill(shape.fill, theme))) } : {};
  const rotation = shape.kind === "comment" || shape.kind === "arrow" || shape.kind === "frame" ? 0 : (shape.rotation ?? 0);
  const minW = shape.kind === "arrow" ? 120 : 160;
  const boxStyle = {
    ...colors,
    left: screen.x,
    top: screen.y,
    width: Math.max(minW / zoom, width),
    height: Math.max((shape.kind === "frame" ? 26 : 44) / zoom, height),
    transform: `scale(${zoom}) rotate(${rotation}rad)`,
    transformOrigin: rotation ? `${width / 2}px ${height / 2}px` : "top left",
    ...(rotation ? { transformOrigin: "center", left: screen.x + (width * zoom - width) / 2, top: screen.y + (height * zoom - height) / 2 } : {}),
  };
  const carets = editor.remoteCarets().filter((c) => c.shapeId === id);

  return (
    <>
    <motion.textarea
      ref={ref}
      value={value}
      initial={{ opacity: 0 }}
      animate={{ opacity: 1 }}
      transition={{ duration: 0.12 }}
      placeholder={shape.kind === "comment" ? "Write a comment…" : shape.kind === "text" ? "Type something" : ""}
      onChange={(e) => {
        const next = e.target.value;
        setValue(next);
        clearTimeout(live.current);
        live.current = setTimeout(() => {
          sendLive();
          // Anchor the caret against the text the others now have.
          reportCaret();
        }, LIVE_MS);
      }}
      onSelect={reportCaret}
      onKeyUp={reportCaret}
      onClick={reportCaret}
      onBlur={() => finish(true)}
      onKeyDown={(e) => {
        e.stopPropagation();
        if ((e.metaKey || e.ctrlKey) && (e.key.toLowerCase() === "b" || e.key.toLowerCase() === "i" || e.key === "`")) {
          e.preventDefault();
          const node = ref.current;
          if (node) {
            const start = node.selectionStart ?? 0;
            const end = node.selectionEnd ?? 0;
            if (end > start) {
              const mark = e.key.toLowerCase() === "b" ? "bold" : e.key.toLowerCase() === "i" ? "italic" : "code";
              sendLive();
              editor.formatLabel(id, start, end, mark, true);
            }
          }
          return;
        }
        if (e.key === "Escape") finish(false);
        else if (e.key === "Enter" && !e.shiftKey) {
          e.preventDefault();
          finish(true);
        }
      }}
      maxLength={500}
      aria-label="Shape text"
      className={`absolute z-20 resize-none text-ink shadow-[0_8px_24px_rgba(17,19,24,0.18)] outline-none ${style}`}
      style={boxStyle}
    />
    {carets.length > 0 && <CaretLayer value={value} carets={carets} className={style} style={boxStyle} />}
    </>
  );
}

const hexColor = (c: number): string => `#${c.toString(16).padStart(6, "0")}`;

/**
 * Other people's carets inside the open text box. A see-through copy of the textarea
 * (same box, font, padding and wrapping) holds the text with a thin colored bar at each
 * caret, so the bars sit exactly where the characters are.
 */
function CaretLayer({ value, carets, className, style }: { value: string; carets: ReturnType<Editor["remoteCarets"]>; className: string; style: React.CSSProperties }) {
  const sorted = [...carets].sort((a, b) => a.index - b.index);
  const parts: React.ReactNode[] = [];
  let at = 0;
  for (const c of sorted) {
    const i = Math.max(0, Math.min(value.length, c.index));
    parts.push(value.slice(at, i));
    at = i;
    parts.push(
      <span key={c.clientId} className="relative inline-block h-[1.1em] w-0 align-text-bottom">
        <span className="absolute -left-px bottom-0 top-0 w-[2px] animate-pulse rounded" style={{ background: hexColor(c.color) }} />
        <span className="absolute -top-[15px] left-0 whitespace-nowrap rounded px-1 text-[9px] font-bold leading-[13px] text-white" style={{ background: hexColor(c.color) }}>
          {c.name}
        </span>
      </span>,
    );
  }
  parts.push(value.slice(at));
  return (
    <div
      aria-hidden
      className={`pointer-events-none absolute z-20 overflow-visible whitespace-pre-wrap break-words border-transparent !bg-transparent text-transparent ${className}`}
      style={{ ...style, backgroundColor: "transparent", color: "transparent" }}
    >
      {parts}
    </div>
  );
}

/**
 * While someone types in a shape I'm not editing, a small "name is typing" flag sits on
 * the shape's corner (their exact caret shows once I open the text too).
 */
export function TypingFlags({ editor }: { editor: Editor | null }) {
  const editing = useUiStore((s) => s.editing);
  const [, tick] = useState(0);
  useEffect(() => {
    if (!editor) return;
    let raf = 0;
    let last = "";
    const loop = (): void => {
      raf = requestAnimationFrame(loop);
      const v = editor.renderer.viewport;
      const key = `${v.x}|${v.y}|${v.zoom}|${editor.remoteCarets().map((c) => `${c.clientId}:${c.shapeId}`).join(",")}|${editor.scene.version}`;
      if (key !== last) {
        last = key;
        tick((n) => n + 1);
      }
    };
    raf = requestAnimationFrame(loop);
    return () => cancelAnimationFrame(raf);
  }, [editor]);
  if (!editor) return null;
  const flags = editor.remoteCarets().filter((c) => c.shapeId !== editing);
  return (
    <>
      {flags.map((c, n) => {
        const s = editor.scene.get(c.shapeId);
        if (!s) return null;
        const p = editor.renderer.worldToScreen({ x: s.x, y: s.y });
        return (
          <div key={c.clientId} className="pointer-events-none absolute z-20 flex items-center gap-1 rounded-full px-2 py-0.5 text-[11px] font-bold text-white shadow" style={{ left: p.x, top: p.y - 22 - n * 20, background: hexColor(c.color) }}>
            <span className="inline-block h-3 w-[2px] animate-pulse bg-white" />
            {c.name} is typing
          </div>
        );
      })}
    </>
  );
}

/** Where a caret in `before` lands in `after`, when one contiguous stretch changed. */
function shiftThrough(before: string, after: string): (caret: number) => number {
  let prefix = 0;
  while (prefix < before.length && prefix < after.length && before[prefix] === after[prefix]) prefix += 1;
  let suffix = 0;
  while (suffix < before.length - prefix && suffix < after.length - prefix && before[before.length - 1 - suffix] === after[after.length - 1 - suffix]) suffix += 1;
  const removedEnd = before.length - suffix;
  const insertedEnd = after.length - suffix;
  return (caret) => (caret <= prefix ? caret : caret >= removedEnd ? caret + (insertedEnd - removedEnd) : insertedEnd);
}
