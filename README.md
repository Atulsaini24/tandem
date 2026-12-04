# Tandem: a local-first collaborative whiteboard, CRDT engine written from scratch

A real-time whiteboard (sticky notes, shapes, connectors, frames, pen, comments) where every
edit works offline, survives a page refresh, and merges with everyone else's — without a
central "source of truth" deciding conflicts. The sync engine is hand-written: no Yjs, no
Automerge. It has a scroll-story homepage, a boards dashboard with templates, live
collaboration (cursors, cursor chat, reactions, follow mode), time travel, export, share
links, and an AI that runs on your own machine.

> **Interview summary:** "I wrote the CRDTs (HLC, LWW map, Kleppmann's move tree, Fugue text),
> proved convergence with property-based tests against reference implementations and with
> deliberately injected bugs, then built offline-first sync, selective undo, time travel, and a
> horizontally scaled server on top — and measured all of it."

## What's in it

| Layer | What | Where |
|---|---|---|
| **CRDT engine** | Hybrid Logical Clock, PN-counter, LWW register & map, move-tree (Kleppmann 2021), Fugue text (Weidner 2023), fractional indexing | [`packages/crdt`](packages/crdt) |
| **Document** | Shapes = tree node + LWW property map; selective undo/redo; restore-to-version | [`packages/doc`](packages/doc) |
| **Sync** | Binary wire format, cursor + outbox protocol, presence, IndexedDB journal, Web-Lock replica leases | [`packages/sync`](packages/sync) |
| **Server** | Ordered per-document delivery, group-commit Postgres log, snapshots, history, Redis fan-out across instances, signed tokens, rate limits | [`apps/server`](apps/server) |
| **AI** | Local model (Ollama) → validated board plan, streaming JSON parser, deterministic layout | [`packages/ai`](packages/ai) |
| **App** | React 19 + PixiJS 8 canvas, engine in a Web Worker; homepage, dashboard and board routes | [`apps/web`](apps/web) |

### Features

| Area | What you can do |
|---|---|
| **Homepage** (`/`) | A cinematic 3D scroll story (Three.js + GSAP ScrollTrigger + Lenis, bloom): the camera flies through a living board while eight named cursors work on it — notes assemble, get dragged into a mind map, the board splits into two offline devices and merges with a shockwave, rewinds inside a clock ring, and AI cards stream out of a glowing orb. Then an **AI Studio** gallery (pinned horizontal scroll) where real decks, charts and a live 3D scene build themselves in, and a marquee of real template previews |
| **Dashboard** (`/boards`) | Your boards with thumbnails, search, star, join by link; start blank or from a template (kanban, retro, flowchart, mind map, brainstorm) |
| **Editing** | Notes, rectangles, ellipses, diamonds, text, frames, pen, comments; **connectors that stay attached**; resize and rotate handles; snapping with alignment guides; align and distribute; copy, paste (text becomes a note), duplicate, Alt-drag to copy; frames carry their contents; wrap a selection in a frame; nudge with arrow keys; minimap and zoom controls; **⌘K command palette** for everything |
| **Together** | Live cursors and selections, **cursor chat** (`/`), **emoji reactions** (1–6), **follow a teammate's view** (click their avatar), live text as people type, synced board name, an **AI team session** (8 bot teammates brainstorm, sort and vote on a topic in their own frame beside your board) |
| **Rituals & presenting** | **Present mode** (frames become slides, cinematic camera, everyone follows), **laser pointer** with a glowing trail, **spotlight**, **dot voting** (5 each, concurrency-safe), a **shared timer** with chime and confetti |
| **Flow** | **Quick-connect** + handles on hover, **radial right-click menu**, springy pop animations, first-visit **guided tour** |
| **Offline & history** | Works with no connection (edits queue on the device and merge later), selective undo (only your own edits), **time travel** slider with restore |
| **Share & export** | Edit and view-only links (server-signed when auth is on), **PNG / SVG / PDF** export of the board or the selection |
| **Layout** | Pro editor: header with Present/Share, left sidebar (**Pages**, **Layers** with search, **Templates**), right panel with **Design** (exact color, position, size, rotation, text, arrange) and **AI** |
| **AI (local)** | **Designed slide decks** (10 themes, 14 layouts including statement, team, pricing, process and 2×2 matrix) that stream in slide by slide, play in Present mode, build in and keep moving on stage, **charts** with KPIs and an insight (bar, ranking, stacked, line, area, pie, donut, funnel, radar), **3D scenes** with ready-made models, real lighting and glow, composed so they always read well, **detailed plans**, **flowcharts and mind maps**, summaries; choose the local model in the panel (qwen3:4b by default) |
| **Templates** | **48 finished templates in 8 categories** in a searchable gallery with live previews: 9 decks (pitch, QBR, launch, marketing, sales, sustainability, onboarding, case study, lesson), 6 dashboards, OKRs, Gantt, Eisenhower, sprint, SWOT, business model and lean canvas, journey map, persona, RACI, org chart, architecture, fishbone, decision tree, user flow, workshops, 3D scenes and study tools |
| **Studio** | Double-click a slide or chart: live preview with animation, layout thumbnails, 10 themes (one slide or the whole deck), every field, a chart data grid with spreadsheet paste, sort and auto KPIs, 6 palettes, and AI rewrites ("make it punchier") |
| **Insert** | Any of 14 slide layouts, 9 chart types or 6 3D scenes in one click, no AI needed |
| **3D explore** | Double-click a scene (or "Explore in 3D"): orbit, zoom, pan, click objects to fly to them, drag to move, recolor, resize, change motion and glow, add or delete objects, pause, fullscreen; changes are saved for everyone |
| **Edit on canvas** | Double-click a slide and click any title, card, number or quote to type right there |
| **Photo → board** | Snap or drop a photo of a whiteboard or sticky notes: a local vision model (gemma3) reads every note, box and arrow, and the board rebuilds it, with each note's real paper color sampled from the photo |
| **Voice** | 🎙️ Say a command ("make a flowchart of our hiring process", "tidy up", "present") or turn on **meeting notes**: it listens, and keeps a frame of notes, decisions and action items (with owners) up to date |
| **Branches** | 🌿 Branch a board to try an idea safely, **compare** side by side with the original, and **merge** back: only what the branch changed is applied, so edits made meanwhile survive |
| **AI teammate & tidy** | "Review" asks the AI for what's missing, risky or duplicated; its cards land next to the notes they're about, with accept/dismiss. **Tidy up** lays out a messy selection (layered if it has connectors, a grid otherwise) |
| **Illustrations** | "Draw" makes a vector illustration: the AI art-directs (background, palette, composition, caption) from a hand-drawn kit of 30 icons, so it always looks finished |
| **Files, embeds & polls** | Drop or paste a **CSV** for a ready chart (type, title, unit and KPIs guessed); paste a **YouTube, Figma or web link** to embed it live; **code blocks** with highlighting; **live polls** that everyone votes on |
| **3D, more** | Import any **.glb / .gltf model** by link, set each object's **height and turn**, and view the scene in **VR or AR** on a headset or phone that supports WebXR |
| **Decks, more** | **Presenter view** in a second window (current and next slide, speaker notes, timer, controls); speaker notes in Studio, written by the AI for its decks; export to **PowerPoint** (with notes) or a **video** |
| **Calls** | 📹 **Video calls on the board**: camera bubbles you can drag, a glow on whoever's talking, mute and camera toggles; peer-to-peer (WebRTC), the server only relays the setup |
| **Comments, more** | **Threads** with replies, **@mentions** with autocomplete and a toast when you're mentioned, resolve/reopen, and a **Comments** inbox (open, @me, resolved) |
| **Accounts (optional)** | Sign in with **email, Google or GitHub** to have your board list on every device and your name on your cursor. Boards you create are yours: choose **who can open them** (anyone with the link can edit, can view, or only people you invite) and **invite by email** as editor or viewer; removing someone closes their open connection at once. Guests keep working exactly as before, offline included |
| **Private boards** | 🔒 **End-to-end encrypted** boards: every change is encrypted in the browser (AES-GCM-256) before it leaves, and the key lives only in the link's `#k=` part, which browsers never send. The server, database and Redis store and relay ciphertext they can't read |
| **Live text** | Colored **remote carets** with names inside the text box, anchored to characters so they never jump when someone types earlier; a "… is typing" flag on the canvas; **bold, italic and code** (Ctrl+B / Ctrl+I / Ctrl+`) that merge like the text does |
| **Peer-to-peer sync** | Edits also travel **browser to browser** over WebRTC data channels (milliseconds on a LAN, and editing continues if the server drops); the server stays the durable log, and every peer's edits are checked like the server would |
| **Phones** | A touch layout: a dock that fits with a labelled **More** sheet, tap-to-place notes, pinch to zoom, hold for the shape menu; tested on an emulated iPhone in CI |
| **Scale** | An **R-tree** spatial index for hit-testing, box selection and snapping, and **viewport culling** in the renderer, built for 50,000+ shapes |
| **Install** | An installable **app** (PWA): its own window and icon, opens offline, "New board" shortcut |
| **Mobile** | Phone layout with drawers, a scrolling dock and a floating AI button; pinch to zoom, two-finger pan, double-tap to edit |

## How it fits together

```mermaid
flowchart LR
  subgraph Tab["Browser tab"]
    direction TB
    UI["UI thread<br/>React · PixiJS · input<br/>Scene = optimistic mirror"]
    W["Web Worker<br/>CanvasDocument (CRDTs)<br/>SyncClient: cursor + outbox"]
    IDB[("IndexedDB<br/>snapshot · log · outbox")]
    AI["Ollama (local model)"]
    UI -- "commands (seq)" --> W
    W -- "patches" --> UI
    W <--> IDB
    UI -. "board plan (streamed JSON)" .-> AI
  end

  subgraph Server["Sync server ×N"]
    R["Room per document<br/>validate · rate-limit · group commit<br/>ordered delivery · history · presence"]
  end

  PG[("Postgres<br/>delta log + snapshots")]
  RD[("Redis<br/>pub/sub between instances")]

  W <== "WebSocket (binary)" ==> R
  R <--> PG
  R <--> RD
```

The sync protocol in one picture: an edit made offline survives a reload and is sent exactly
once, while the other client's edits arrive as only what's missing.

```mermaid
sequenceDiagram
  participant A as Alice (offline)
  participant DB as Alice's IndexedDB
  participant S as Server
  participant B as Bob
  A->>DB: edit → log + outbox (one transaction)
  Note over A,DB: page reload: replica lease (Web Lock) resumes<br/>doc, cursor = 41, outbox = [#7]
  B->>S: PUSH (Bob's edit)
  S->>S: append → seq 42
  S-->>B: ACK 42
  A->>S: HELLO since=41
  S-->>A: DELTA 42 (only what's missing)
  S-->>A: WELCOME
  A->>S: PUSH #7 (from the outbox)
  S->>S: append → seq 43 (stored once per client+seq)
  S-->>A: ACK 43 → outbox empty
  S-->>B: DELTA 43
```

- **Every edit is local first.** It applies to the worker's CRDT immediately, is journaled to
  IndexedDB in the same step, and is pushed to the server when there's a connection.
- **The server orders, it doesn't decide.** It numbers each document's deltas (1, 2, 3…), stores
  them, and relays them. Conflicts are resolved by the CRDTs, identically on every replica.
- **Reconnecting sends only what's missing:** the client says "I've seen up to N"; it gets N+1….
  Its outbox (unacknowledged edits) is resent; the server stores each edit exactly once.

## Run it

Requirements: Node 22+, pnpm 10, Docker (for Postgres/Redis; optional for plain dev).

```bash
pnpm install
pnpm db:up          # Postgres :5433 + Redis :6380 (docker compose)
pnpm dev            # web on :5173, sync server on :8787
```

Open `http://localhost:5173` for the homepage, or `/boards` to start a board. Open the same
board in two windows to collaborate. Try: go offline (click "Synced" next to the board name),
edit in both, refresh the offline one, go back online. Press `/` to chat at your cursor,
`1`–`6` to react, click the other person's avatar to follow them, `⌘K` for every command.
Open **History** (clock icon in the dock) and drag the slider.

Video calls work between browsers that can reach each other directly (same network, or
localhost). Across the internet, list STUN/TURN servers in `VITE_ICE_SERVERS` (a JSON array
of `RTCIceServer`s); none are contacted by default. Photo → board needs a vision model:
`ollama pull gemma3:4b`.

**Demo video.** The landing page plays a short tour of every feature. It's recorded from the live app by script, with narration, subtitles and music, so it can be remade after any change. See `apps/e2e/demo/README.md`.

**Hosted AI and calls on any network (optional).** Without Ollama, the AI and voice run
on the sync server's hosted model: set `AI_API_KEY` (a free [Groq](https://console.groq.com)
key works; any OpenAI-compatible provider via `AI_BASE_URL` / `AI_MODEL`). The key stays on
the server and each visitor is rate limited. For video calls between phones on strict
mobile networks, add a TURN relay: `TURN_CF_KEY_ID` + `TURN_CF_API_TOKEN` (Cloudflare's free
TURN) or `TURN_URLS` / `TURN_USERNAME` / `TURN_CREDENTIAL`. The server hands browsers
short-lived logins at `/ice`. See `.env.example`.

**Accounts (optional).** Set `BETTER_AUTH_SECRET` on the server to turn on sign-in
(Better Auth; users, sessions and board access are stored in the same Postgres, or in memory
without `DATABASE_URL`). Google and GitHub sign-in appear when their OAuth keys are set,
and "Forgot password?" when `RESEND_API_KEY` is. Locally: run the `sync-accounts` launch
configuration, or `BETTER_AUTH_SECRET=anything-32-chars-long pnpm dev`; Vite proxies `/api`
to the server so the session cookie is same-origin. See `.env.example`.

The server compacts open documents every 15 minutes (`GC_INTERVAL_MS`, 0 turns it off).
Each device holds a 7-day lease; a device that comes back after its lease expired is told
to reload and its offline edits are replayed on top.

Without `DATABASE_URL` the server keeps documents in memory. Configuration: see
[`.env.example`](.env.example) and [`apps/server/src/main.ts`](apps/server/src/main.ts).

```bash
pnpm check          # lint + typecheck + all tests (Postgres/Redis tests run if the env vars are set)
pnpm build && pnpm e2e   # browser tests (Playwright) on the production build; PW_CHANNEL=chrome uses your Chrome
pnpm build
```

## Correctness

Every CRDT is tested three ways: named scenarios, algebraic laws (merge is commutative,
associative, idempotent), and **fuzzed convergence against an independent reference
implementation** — 10,000 random histories each, with skewed clocks and late, duplicated and
reordered delivery. Tests are themselves tested: each milestone injects plausible bugs
(e.g. "apply moves in arrival order", "ACK outside the ordered stream") and confirms they fail.

Highlights:
- **Move tree:** concurrent "A into B" and "B into A" never create a cycle; matches a
  sort-and-replay reference for every delivery order.
- **Text:** three people typing at the same spot (forward or backward) never interleave words.
- **Undo:** undoing all of Alice's edits never changes a property Bob currently owns
  (1,000 random interleavings).
- **Sync:** offline edits sync after reconnect with *only the missing deltas* — counted on the wire.
- **Multi-instance:** 3 servers with a bus that reorders and *loses* messages; every client still
  ends with exactly the store's full log applied.

## Performance

### Rendering (M4)

5,000 shapes on screen, 500 of them moving every frame through the real path (UI → worker →
patch → renderer) while panning and zooming: **main-thread work 2.9 ms median, 3.9 ms p95** per
frame — under a quarter of a 60 fps frame. The CRDT update for those 500 shapes takes 0.6 ms in
the worker, off the UI thread. (`Benchmark` button in the app.)

### Sync server (M8)

Load generator: real server **processes**, real Postgres (+ Redis for 2 instances), and
100–400 real `SyncClient`s — the same code the browser runs — each editing 10×/s. Latency is
end to end: an edit leaving one client → arriving at the other 4 clients on its document.
Every run ends with a correctness check: **0 diverged documents in every run below.**

| Run | Servers | Routing | Edits/s | Deliveries/s | p50 | p95 | p99 |
|---|---|---|---|---|---|---|---|
| A | 1 | — | 920 | 3,679 | **43 ms** | 67 ms | 79 ms |
| C | 1 | — | 1,937 | 7,748 | **90 ms** | 160 ms | 220 ms |
| E | 2 | by document | 1,958 | 7,831 | **76 ms** | 174 ms | 258 ms |
| B | 2 | split (worst case) | 980 | 3,921 | 77 ms | 193 ms | 232 ms |
| D | 2 | split (worst case) | 1,945 | 7,778 | 284 ms | 532 ms | 649 ms |
| G | 1 | — | 3,832 | 15,330 | 270 ms | 535 ms | 756 ms |
| F | 2 | by document | 3,678 | 14,713 | 300 ms | 576 ms | 790 ms |

What the numbers say:
- **Group commit was the big win.** Before it, the same 1,000 edits/s had a **p50 of 1,436 ms**
  and 2,000/s fell behind by 13 s: every delta was its own Postgres transaction (~4 round
  trips), serialized per document. Now edits that queue up while a transaction runs go in the
  next one together. (With an in-memory store the same load runs at p50 3 ms — that's how the
  database was identified as the bottleneck, rather than guessed.)
- **Route by document.** When one document's clients are split across instances, every edit
  crosses Redis and both instances contend on that document's lock (D: 3× the latency of C).
  When a load balancer hashes on doc id (E), the bus is idle and 2 instances match or beat 1.
  Redis then exists for correctness when clients do end up split — not for the hot path.
- **The ceiling here is the laptop, not the design.** Everything — 2 servers, Postgres, Redis
  and up to 400 clients — shares one 4-core i5-11300H (Windows, Docker Desktop). At 4,000
  edits/s, two instances don't beat one because they share the same CPU and database. The load
  generator itself starts lagging there too (event-loop p99 55 ms), so treat F/G as a lower
  bound on what the servers can do.

Reproduce: `pnpm db:up`, then
`pnpm --filter @canvas/server load -- --instances 2 --docs 40 --clients 5 --rate 10 --seconds 20 --routing affinity`.

## Local AI

`AI` in the dock opens an assistant that runs on [Ollama](https://ollama.com) **on your
machine** — prompts and boards never leave it. Default model `gemma3:4b` (3.3 GB;
`ollama pull gemma3:4b`).

- **Board:** "Sprint retro: went well, didn't, actions" → a titled board of colored columns.
- **Flowchart / Mind map:** "How a pull request gets merged" → steps, decisions and
  connectors; nodes appear as they stream, then glide into a layered (or radial) layout
  with the arrows following.
- **Summarize:** reads the board (or the selection) and writes a summary, key points and
  **what's missing**, as a frame of notes beside it.
- **Organize notes:** select sticky notes → they're sorted into columns. Your notes *move*;
  nothing is duplicated.

How it's built: the model returns content through a JSON schema Ollama enforces (never
coordinates; layout is deterministic code). The JSON is parsed *while it streams*, so cards
land one by one as the model writes. All output is validated and capped. The result is
ordinary local edits in one undo group: it syncs to everyone, and one Ctrl+Z removes it.

Measured with `pnpm --filter @canvas/ai eval` (gemma3:4b, CPU only, ~12 tokens/s):

| Case | First card | Total | Cards | Notes placed |
|---|---|---|---|---|
| Create: app launch | 5.4 s | 37.7 s | 30 | — |
| Create: retro | 3.6 s | 14.2 s | 9 | — |
| Organize: 8 notes | 3.0 s | 12.5 s | 8 | **8 / 8** |

Diagrams and summaries, measured with `pnpm --filter @canvas/ai eval:diagram`:

| Case | First node | Total | Nodes / edges | Unconnected |
|---|---|---|---|---|
| Flowchart: pull request | 17.1 s | 58.5 s | 13 / 13 | 0 |
| Flowchart: refund process | 3.0 s | 40.5 s | 11 / 11 | 0 |
| Mind map: team offsite | 2.2 s | 13.1 s | 17 / 16 | 0 |
| Mind map: newsletter | 2.0 s | 12.9 s | 17 / 16 | 0 |
| Summarize a kanban board | — | 14.4 s | summary + 5 points + 5 missing | — |

The eval also caught a real failure the unit tests couldn't: the first "organize" design let
the model copy note text, and gemma3:4b did, placing 0/8 notes and making 8 duplicates. The
fix makes the model answer with note *numbers* only (see D046). The diagram eval found two
more (edges wired by label, mind-map ids lost); see D058.

## Demo

A 4-minute walkthrough script (real-time, offline refresh, conflicts and selective undo, time
travel, local AI): [`docs/DEMO.md`](docs/DEMO.md). Dark mode follows the system, or use the
theme toggle in the top bar. View-only links (`?mode=view`, or a viewer `?token=`) open the
board read-only.

## Design decisions

Every non-obvious choice — what was picked, what was rejected, and why, including the bugs that
changed the design — is in [`DECISIONS.md`](DECISIONS.md). Known gaps and next steps are in
[`LATER.md`](LATER.md).

## Demo video

`node scripts/record-demo.mjs` records a 60-second demo (homepage, a deck in Present mode,
two people merging offline edits) to `docs/tandem-demo.webm` (not committed), using your
installed Chrome. Start the dev servers first (`pnpm dev`). The full product video on the
landing page is made by `apps/e2e/demo` instead.

