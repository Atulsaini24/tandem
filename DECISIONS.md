# Engineering decisions

Every non-obvious tradeoff goes here: what we chose, what we rejected, and why.

## D001 — Engine first, UI second
The CRDT engine lives in `packages/crdt` with no DOM, network or storage dependencies.
If the engine is wrong, everything built on it is wrong, so it is built and proven
(property-based convergence tests) before any canvas or server exists.

## D002 — Monorepo (pnpm workspaces + Turborepo)
The engine, wire protocol, web app and sync server share types. One repo keeps them
in lockstep; Turborepo caches builds and runs tasks in dependency order.

## D003 — Hybrid Logical Clocks instead of wall clocks or Lamport clocks
- **Wall clocks** (`Date.now()`) are wrong on real devices: they drift and jump backwards.
  A user whose laptop is 2 minutes behind would "lose" every edit war.
- **Lamport clocks** fix ordering but carry no real time, so we can't show "edited 3 min
  ago" or do time-travel by date.
- **HLC** keeps physical time when it can and falls back to a logical counter when it
  can't. After observing a remote timestamp, every later local timestamp is greater,
  so "I saw your change, then changed it" always wins, whatever the clocks say.
- Ties are broken by replica id, which makes timestamps globally unique and gives a total
  order. **Requirement:** replica ids must be unique per tab/device.

## D004 — Delta-state CRDTs
Each mutation returns a small *delta*, which is itself a valid state, merged with the same
join function as full states.
- vs **operation-based**: op-based needs exactly-once, causally-ordered delivery from the
  network. Delta-state tolerates loss, duplicates and reordering, because merge is
  commutative, associative and idempotent (tested as semilattice laws).
- vs **full state-based**: we never ship the whole document per edit, only the delta.
- Same merge for deltas and full snapshots means sync-on-reconnect is just "merge the
  other side's state".

## D005 — Last-Writer-Wins per property, not per object
A shape is an LWW map: each property (x, y, color...) resolves independently. Two users
changing color and position at the same time both keep their change. LWW is the right
semantic for scalar properties; it is the WRONG semantic for text (D-later: Fugue) and for
tree moves (D-later: Kleppmann move op).

## D006 — Deletes are tombstones
A delete is stored as a timestamped tombstone, so a delete beats an older `set` that
arrives later over the network. Cost: tombstones accumulate (garbage collection is in
LATER.md and needs causal-stability info from the sync layer).

## D007 — How correctness is tested
Three layers, all on every CRDT:
1. **Unit tests** for named scenarios (causality, late delete, concurrent writes).
2. **Semilattice laws** via property-based tests on random states.
3. **Convergence fuzzing**: 3 replicas with skewed and backwards-jumping clocks, random
   interleaving of edits and deliveries (late, duplicated, self-delivered), then every
   replica receives everything twice in its own random order. Checked against an
   **oracle** (the true total / the globally-latest write), not just "replicas agree",
   because replicas can agree on the wrong answer. 10,000 histories per CRDT.
4. **Mutation check**: deliberately breaking `mergeInto` to "last arrival wins" makes the
   suite fail with a shrunk 2-write counterexample, so the tests can actually catch bugs.

## D008 — Tree moves use Kleppmann's undo-do-redo algorithm
Problem: Alice moves A into B while Bob moves B into A. Applying both creates a cycle and
the subtree disappears from the document. Alternatives considered:
- **LWW on `parent`**: converges, but can still form cycles (each replica accepts both).
- **Lock / server decides**: breaks offline editing, which is the whole point.
- **Kleppmann et al. 2021 (chosen)**: keep a timestamp-ordered op log; a late op is
  inserted into the past by undoing newer ops, applying it, and redoing them. Any op that
  would create a cycle *at its point in history* is skipped. Every replica makes the same
  skip decisions, so all trees are identical and acyclic.
- Fits D004: state = set of move ops, merge = set union, tree = pure function of the set.
- Cost: a late op costs O(number of newer ops) undo/redo. The log grows forever until
  truncation (LATER.md).

## D009 — Structure and properties are separate CRDTs
The move tree only stores `parent` and sibling `position`. Shape properties (x, y, color,
text...) live in a per-node LWW map. Moving a shape and recoloring it concurrently never
conflict, and the tree log stays small.

## D010 — Sibling order with fractional indexing
z-order is a base-62 string between neighbours (`positionBetween`). Reordering one shape
writes one value instead of renumbering every sibling. Concurrent inserts in the same gap
may get equal positions; ties are broken by node id, so order is still deterministic.

## D011 — Local cycles are errors, remote cycles are silent skips
A user can't drop a group into itself: `move()` throws `TreeCycleError` and the UI blocks
it. But a remote op that creates a cycle *because of concurrency* is legal and must be
skipped deterministically. Throwing there would make replicas diverge.

## D012 — Delete is a move to TRASH
Deleting is a move, so it goes through the same conflict logic, takes the subtree with
it, and is undoable (move it back). A concurrent "move into deleted group" stays in TRASH.

## D014 — Text uses Fugue, not RGA, YATA or OT
- **OT** (Google Docs style) needs a central server to transform ops. It doesn't work
  peer-to-peer or offline-first.
- **RGA / Logoot / LSEQ** converge, but concurrent text typed at the same spot can
  *interleave*: "hello" + "world" → "hweolrllod". RGA does this for backward typing.
- **YATA (Yjs)** avoids most interleaving, but is harder to reason about.
- **Fugue (Weidner & Kleppmann 2023, chosen)**: characters form a tree of left and right
  children. A run of typing builds its own chain, and an in-order walk emits whole
  subtrees, so concurrent runs stay contiguous whether typed forward or backward.
  Simple rules, proven non-interleaving.

## D015 — Text state is two grow-only sets
State = (set of inserted characters, set of deleted ids). Merge is set union, and the
text is a pure function of the state, which fits D004. Two ordering problems are handled
inside merge instead of requiring a causally-ordered network:
- an insert whose parent hasn't arrived waits in a **pending buffer**;
- a delete that overtakes its insert is recorded anyway (tombstone first).
Deleted characters stay in the tree as tombstones, because later inserts may be anchored
to them.

## D016 — Text is tested three ways
1. **Model-based**: on one replica, every random edit sequence matches a plain JS string.
2. **No interleaving**: 3 replicas type words (forward or backward) at the same spot;
   every word must appear unbroken. 5,000 cases.
3. **Convergence vs a from-scratch rebuild**: 10,000 fuzzed histories.
Mutation checks: the naive "always attach right" rule fails 6 tests, including backward
interleaving and the string model; storing siblings in arrival order fails 4, including
the fuzz.

## D017 — The engine runs in a Web Worker; the UI thread keeps an optimistic mirror
CRDT work (HLC, op logs, undo/redo on late ops, merges) never runs on the UI thread, so a
burst of remote ops in M5 can't drop frames. The UI thread holds `Scene`: plain shape
objects that local edits update *immediately*. Each command carries a sequence number;
the worker echoes it on its patch, and a patch older than the latest local edit of a shape
is ignored, so dragging never snaps back to a stale position. Drag updates are coalesced
to one engine command per frame.

## D018 — Shapes are tinted sprites of shared textures
Each shape is a `Sprite` of `Texture.WHITE` (rect) or one generated circle texture
(ellipse), colored with `tint` and sized by scale. Same texture means Pixi batches thousands
of shapes into a few draw calls, and moving a shape is a transform change with no geometry
rebuild. Tradeoff: ellipse edges come from a 256px texture, so they soften at extreme zoom.
Real vector paths, when needed, become a separate render path.

## D019 — Own hit-testing; Pixi's event system is off
`stage.eventMode = "none"`. Hit-testing is a reverse z-order loop in world coordinates
(`hit-test.ts`): exact ellipse hits instead of bounding boxes, unit-testable without a
browser, and no per-event walk of 5,000 display objects. When counts outgrow a linear
scan, an R-tree drops in behind the same functions.

## D020 — Document model = composition of CRDTs (`packages/doc`)
A shape is a MoveTree node (structure + z-order) plus an LWWMap (properties), sharing
one HLC. Remote property data is untrusted: anything incomplete or malformed reads as
"not renderable" instead of crashing. Bulk creates use `positionsBetween` (bisection), so
5,000 shapes get z-keys of at most 6 characters instead of hundreds.

## D021 — Workspace packages resolve to TypeScript source in dev
Each package's `exports` lists a `"source"` condition first. Vite, Vitest and `tsc`
(`customConditions`) resolve it to `src/*.ts`, so editing the engine hot-reloads the app
and tests and typechecks need no build step. Node and published builds use
`dist/` via the default condition.

## D022 — Performance is measured, not eyeballed
`editor.benchmark()` drags 500 shapes along a circle through the real path (Scene → worker
→ patch → renderer) while panning and oscillating zoom for 5s.

**The gate is main-thread work per frame, not fps.** FPS is capped by the display and by
how the browser schedules the page. The first version of the gate ("avg ≥ 55 fps") failed
in the embedded preview pane, which delivers ~30 frames/s even to an EMPTY page, so it
was blaming the app for the monitor. Now the benchmark brackets each frame with ticker
hooks (first callback → after Pixi's render) and the gate is:
**p95 main-thread work ≤ 8 ms**, half of the 16.7 ms a 60fps frame allows, leaving the
other half for GPU and compositor. FPS is still reported, labelled "display".

Measured (M4, 5,000 shapes, 500 moved per frame, pan + zoom, preview pane):
- frame work: **2.9 ms median, 3.9 ms p95** → PASS, ~4× headroom vs 60fps
- worker: **0.6 ms** per 500-shape update (off the UI thread)
- fps equal to the empty-page baseline (~31 in that pane): the app costs no frames
- 5,000 shapes created and drawn end to end in 235 ms

## D023 — Sync = server sequence numbers + client outbox
The server appends every accepted delta to a per-document log and numbers it 1, 2, 3...
- **Cursor:** each client remembers the highest number it has seen. On reconnect it sends
  `HELLO since=N` and gets exactly the deltas after N. That's the whole catch-up protocol:
  no version-vector diffing, no full-state exchange.
- **Outbox:** local deltas stay queued until ACKed and are resent on every connect.
  The server stores each `(clientId, clientSeq)` once (UNIQUE constraint in Postgres), so
  a resend after a lost ACK is harmless. CRDT merges are idempotent anyway; this keeps the
  log clean.
- **Ordering:** one async queue per document (`Room`) does reading the backlog, joining
  the broadcast set, appending and relaying. So no delta can slip in between a client's
  backlog and its live stream: nothing is missed or sent twice.
- Considered: exchanging version vectors or state diffs peer-to-peer. That's more general,
  but costs more per reconnect and still needs a durable place for offline peers. A central
  log makes the server the natural place for auth, validation and persistence (M7/M8).

## D024 — Binary wire format with a string table
Varints, plus a per-message string table (replica ids, node ids and keys stored once,
then referenced by index), plus tagged values. **A 5,000-shape create is 755 KB vs 5.0 MB
as JSON (15%).** The server stores and relays the exact bytes a client pushed, with no
re-encoding. Decoding is hostile-input-safe: bounds-checked reads, counts checked against
the remaining bytes (a forged length can't allocate gigabytes), and only `DecodeError` is
ever thrown (fuzzed with random bytes and every truncation of valid input). The property
test caught a real bug: 2^52 passed the "compact int" check but zigzags to 2^53, past the
safe-integer limit.

## D025 — The server validates every push
Before a delta reaches the log: it must decode; every timestamp's replica must equal the
connection's clientId (a client can't forge someone else's edits); and no timestamp may
be more than 60s in the future (one broken clock would otherwise drag every HLC forward
forever, the clock-drift item from LATER.md). Rejection is fatal for that connection only;
other clients are unaffected (tested).

## D026 — `ws`, not uWebSockets.js (for now)
uWS installs prebuilt native binaries from GitHub, not npm. Nothing measured so far says
the socket layer is the bottleneck: the CRDT merge runs on clients, and the server only
validates and relays bytes. The transport is confined to `server.ts`; M8's load test
decides whether swapping is worth it.

## D027 — Edits never wait for a repaint
Found in the two-tab test: drag moves were batched to "next animation frame", but browsers
pause frames in background tabs, so a move made just before switching tabs never left
the tab. The fix sends queued moves on the next frame or after 50ms (whichever is
first), and immediately when the page becomes hidden. Rendering cadence and data
durability are now independent.

## D028 — Sync is tested at the wire, not just at the result
The gate counts DELTA messages *as they arrive*, before the client's own "already seen"
filter. Otherwise a server that resent the whole history would pass, because the client
quietly drops the duplicates. Mutation checks: ignoring `since`, dropping dedupe, skipping
the replica check, and not resending the outbox each fail at least one test.

## D029 — One contract test suite for every Store
`store.test.ts` runs the same contract (per-document numbering, dedupe, exact tail reads,
bytes intact up to 70 KB, survives a reconnect) against `MemoryStore` and `PostgresStore`.
The fast in-memory store used by the other server tests is only trustworthy if it behaves
exactly like the production store, and this suite is what makes it so. Postgres tests run when
`DATABASE_URL` is set: locally via `pnpm db:up` (docker-compose, port 5433), and in CI
via a Postgres service container. A second suite runs the M5 gate end to end over
Postgres, including a full server + connection-pool restart.

Dedupe has two layers: `ON CONFLICT DO NOTHING` makes a resend a clean "duplicate", and
the `UNIQUE (doc_id, client_id, client_seq)` constraint refuses to store a duplicate even
if that clause is removed (mutation-tested: 2 contract tests fail with a constraint error).

## D030 — Offline persistence is a journal, with one transaction per logical step
IndexedDB holds, per (document, replica): a snapshot, a log of deltas applied since that
snapshot, the outbox, and a small record (cursor, nextClientSeq). Restoring = snapshot +
replay log; the outbox and cursor resume the sync session exactly where it stopped.
- **The cursor is never saved ahead of the data.** A remote delta and its cursor commit in
  one transaction, and a local edit commits its log entry, outbox entry and nextClientSeq
  together. A crash can lose the newest step; it can never leave a state that skips one.
- Writes queued in the same tick commit in one transaction (a drag doesn't mean 60 tx/s).
- Compaction: every 500 log entries, the log becomes one snapshot, so restore time stays
  flat. Snapshots live in their own store, so the frequently rewritten record stays small.
- Considered: saving the whole document on a timer. Simpler, but loses up to one interval
  of edits and rewrites megabytes per save.

## D031 — Replica ids are leased with Web Locks
Two live tabs must never share a replica id: their HLC timestamps and clientSeqs would
collide, and the server would drop one tab's edits as "duplicates" of the other's. Each
persisted replica is leased with `navigator.locks` (held until the tab/worker dies). A new
tab resumes a replica only if no living tab holds it; otherwise it starts a fresh replica,
seeded with the most recent persisted state (and cursor) but not its outbox: those
unsent edits belong to the tab that's still alive.
Found in review, not testing: React StrictMode creates two editors in dev. If both
opened the document, the throwaway's worker would take the lease and the real editor would
start fresh, stranding the last session's unsent edits. Only the surviving editor now
calls `connect()`.

## D032 — Browser-only code has its own entry point
`@canvas/sync/offline` (IndexedDB, Web Locks) is separate from `@canvas/sync` (codec,
messages, client). The Node server imports only the latter and its tsconfig has no DOM
types, so browser APIs can't creep into server code. Server tests that play the browser
(fake-indexeddb) use a separate `tsconfig.test.json` with DOM types.

## D033 — Presence is ephemeral and separate from the document
Cursor (world coordinates), selection, name and color are sent ~25×/s, latest wins. The
server relays presence and never stores or orders it with deltas. It replays everyone's
latest presence to someone joining, and broadcasts LEAVE when a connection closes.
Receivers ease each cursor toward its latest position with frame-rate-independent
exponential smoothing, so 25 updates/s look like 60fps motion. Cursors are drawn in screen
space (same size at any zoom), and remote selections are outlined in their owner's color.
Presence is decoded defensively: a malformed payload is ignored, never fatal.

## D034 — Selective undo: restore only what is still yours
An undo step records, for each value this replica wrote, the write's timestamp and the
value it replaced. Undo restores a value only if that write is still in effect: the
LWW entry's timestamp, or `MoveTree.placedBy` for placement. If anyone has written it since,
their change stays, and the user is told how many shapes were left alone. The restore is
a new write with a new timestamp that syncs like any edit; history is never rewritten.
- **Retargeting:** after an undo restores a value under a new timestamp, other undo/redo
  steps that referred to the original write are pointed at the new one. Found by the
  property test ("create, delete, undo, undo" skipped the second undo without this).
- **Grouping:** every step of a drag carries one group id and undoes as one step. Within
  a step the first "before" and the latest timestamp win.
- **Verified:** undo-all/redo-all returns to empty/end over 1,000 random histories, and
  undoing all of Alice's edits never changes a property Bob owns (1,000 interleavings).
  In the browser: Alice's undo skipped the shape Bob had moved since, restored the one he
  hadn't, and Bob's own shape was untouched.
- Considered: a global undo that reverts the last op regardless of author (surprising in
  multiplayer); undo by inverse operations (wrong once others have edited the same thing).

## D035 — History lives on the server; snapshots make it cheap
The server's delta log is never truncated: it IS the document's history. Every 500
deltas it stores a snapshot (the merged state). Two uses:
- **Fast joins:** a client 50+ deltas behind a snapshot gets the snapshot as one big
  (idempotent) delta, then only the tail. A late joiner to a 130-delta doc received 31
  messages instead of 130.
- **Time travel:** the state at seq N = nearest snapshot ≤ N + replaying at most 500
  deltas. The client previews it read-only (live updates continue underneath), and the
  canvas tweens between versions. "Restore" makes the live doc match the version as one
  undoable step (`restoreTo`), so a restore never destroys anything.
- Verified against an independent replay at 10 seqs, including both sides of snapshot
  boundaries.

## D036 — Recovering from server amnesia
Found in the browser: a dev-server restart wiped the in-memory store, and the clients
reconnected with cursors ahead of the server's head. The server's new seqs 1, 2, 3...
looked "already seen", so every later edit would have been silently dropped. Now a WELCOME
with head < cursor resets the cursor, and each client re-pushes the ops it authored
itself (the server only accepts a client's own ops, D025). Together, the connected clients
restore everything they know. The same applies to a database restored from an older
backup. Tested; disabling the check makes the test fail.

## D037 — Multiple instances: one ordered stream per document, per instance
Instances share the Postgres log and relay through Redis pub/sub, one channel per document.
The hard part is ordering. An instance learns seq N from the bus but appends N+1 itself. If
N+1 reached a client first, its cursor would pass N and N would be discarded as "already
seen", lost for good. So each instance's `Room` releases seqs strictly in order (delivered+1,
+2, ...), buffering early arrivals:
- **ACKs go through the same stream.** An ACK moves the sender's cursor too, so acking N+1
  before N is delivered loses N the same way. Mutation-tested: sending ACKs immediately makes
  the gate fail.
- **Gaps are filled from the store** after 100 ms. Seqs are assigned under a per-document
  advisory lock (`pg_advisory_xact_lock`) and published after commit, so a committed N+1
  implies a committed N.
- **Lost messages:** Redis pub/sub is fire-and-forget, and a lost LAST delta creates no gap
  to notice. Rooms with clients compare their position with the store's head every second.
  Tested with a bus that drops 50% of messages; removing the check fails it.
- **Tested with a hostile in-memory bus:** 3 instances, random delays (reordering), 25
  random histories with disconnects. Every client must equal the store's full log. A
  counter proves reordering really happened. Plus one test over real Redis + Postgres
  (gapless seqs 1..201 with 4 writers on 2 instances; removing the lock gives duplicate-key
  errors).
- Considered: routing each document to one owner instance only (simpler ordering, but
  needs a proxy layer and failover). Kept as a deployment recommendation (D040), not a
  correctness requirement.

## D038 — Group commit
Measured, not guessed: with Postgres, 1,000 edits/s had a p50 latency of 1,436 ms. The same
load against the in-memory store had 3 ms, and the load generator's event loop was healthy,
so the database path was the bottleneck: each delta was its own transaction (~4 round
trips), serialized per document. Now pushes queue per document, and one transaction appends
everything queued so far (one lock, one duplicate check, one multi-row INSERT). The batch
size grows with load on its own. Result: p50 **43 ms** at 1,000/s, **90 ms** at 2,000/s.
Duplicates are detected before numbering, so a duplicate never takes a seq (a gap would stall
ordered delivery forever). Tested, including duplicates inside one batch.

## D039 — Rate limits are backpressure, plus client flow control
The first version disconnected a client over its rate. The flood test found a livelock: the
client resent its whole outbox on reconnect, the resends were duplicates that used up the
budget, and nothing new ever got through. Now:
- **Client:** at most 64 pushes in flight, and more are sent as ACKs return (like a TCP window).
- **Server:** over-limit pushes wait in order for tokens. Only a client queueing far more
  than an honest client can (2× burst) is disconnected (4429). The flooding test now
  completes on one connection.

## D040 — Load balancing: route by document
Splitting one document's clients across instances is correct but costs 3× latency at
2,000/s (every edit crosses Redis, and the instances contend on the document's lock). With
routing by document (e.g. consistent hashing on doc id), 2 instances matched or beat 1 and
the bus carried nothing. Recommendation: hash on doc id at the load balancer; Redis
guarantees correctness when clients end up split anyway (failover, rebalancing).

## D041 — Auth: signed tokens, verified by the sync server
HMAC-SHA256 tokens (claims: doc, user, role, expiry), compared in constant time. The sync
server verifies and never stores sessions. Issuing tokens is the app backend's job after
sign-in (`pnpm --filter @canvas/server token` mints dev tokens). Roles: `editor` can push;
`viewer` receives everything but every push is rejected. Without `AUTH_SECRET` the
server runs open, which is the dev default.

## D042 — Load generator in Node instead of k6
The plan said k6. But k6 would need a second copy of the binary codec in its own JS
runtime, so it would test a model of the client, not the client. The generator runs the
real `SyncClient` against real server processes, measures end-to-end latency, and fails if
any document diverged. It also reports its own event-loop delay, so an overloaded
generator can't pass itself off as a slow server.

## D043 — Local AI: the model writes content, code writes geometry
The assistant runs on Ollama on the user's own machine (default `gemma3:4b`, 3.3 GB), so
prompts and boards never leave it and nothing costs money per request. The model is asked
for a **board plan** (title, columns, item texts) through a JSON schema that Ollama enforces
during decoding. It never produces coordinates: small models are good at content and bad
at geometry. `layout.ts` places cards deterministically, and a property test shows that no
two cards ever overlap, whatever the model outputs.

## D044 — Stream the plan, place cards as they finish
At ~12 tokens/s on this CPU, a board takes 15–40 s. An incremental JSON parser
(`json-stream.ts`) reports each value the moment it's complete, so each card lands as soon
as its `}` streams in. Measured on the real model: **first card 3–5 s after asking** (18 s
when the model first has to load), full board 12–38 s. A card's position depends only on its
(column, index), so it can be placed before the rest of the board exists. The parser
is property-tested: for any JSON, cut at random points, it reports exactly what
`JSON.parse` sees, with correct paths.

## D045 — The model's output is untrusted input
Everything is cleaned before it can become an edit: control characters stripped, text
capped, colors limited to the palette, at most 6 columns × 10 cards, note references
checked (an integer, in range, used once). A property feeds arbitrary JSON through the
reader. The model never touches the CRDT. Its events become ordinary local edits in one
undo group: they sync to collaborators like anyone's edits, and **one Ctrl+Z removes the
whole result** (verified in the browser: 16 shapes → 0 → 16).

## D046 — "Organize" refers to notes by NUMBER (found by evaluating the real model)
The first design let the model write organize items as `{text, source}`. All unit tests
passed. But the real-model eval (`pnpm --filter @canvas/ai eval`) showed gemma3:4b
copying each note's text and never setting `source`: **0 of 8 notes placed and 8 duplicate
cards** that the app would have accepted as "new ideas". Fix: organize mode uses its own
schema in which columns hold only note numbers, so constrained decoding makes copying
impossible, and the card text comes from the user's note, never from the model. Result:
**8 of 8 placed**, 0 duplicates; in the browser, 7 of 7 notes moved and none were
duplicated. A regression test pins the exact failure. Lesson: tests prove the pipeline is
*safe* with any output; only an eval against the real model shows whether the output is
*good*.

## D047 — Mutation checks must compile
During M9 two "mutations" deleted a line and left a dangling `else`. The test file then
failed to load, which looked like a caught bug but proved nothing. Mutations now replace
code with valid code (e.g. `index += 1` → `index += 0`), and a result only counts if
specific named tests fail. Re-checked: every earlier milestone's mutations failed named
tests, so they were real.

## D048 — Dark mode: semantic tokens, and display-only color adjustments
UI components use semantic tokens (`paper`, `ink`, `hover`, `edge`, `field`), never
raw black/white, and each token has a light and a dark value. The theme resolves the system
setting unless the user picks one (remembered per viewer), and an inline script in
`index.html` applies it before first paint, so there's no flash. The canvas follows the
theme for background, grid dots and selection. Shape fills are shared document data and
never change with a viewer's theme, but a near-black shape disappeared on the dark canvas
(the AI's title banner, found in the browser). So in dark mode the renderer *draws* very dark
fills as a lifted slate. Display only, nothing written back, and other viewers are unaffected.

## D049 — Viewers learn their role up front (protocol v3)
D041 made the server reject a viewer's pushes, but the UI still offered editing tools that
would fail. Now WELCOME carries `readOnly`, and the client locks every edit path through
one flag (`Editor.locked`), the same one time-travel preview uses, so there's no second
code path to forget. The toolbar disables editing tools and the sync pill says "View only".
Tested: a viewer's client reports `readOnly: true`, an editor's `false`.

## D013 — Tree correctness is checked against a reference implementation
The test oracle is a 10-line naive version: sort every op by timestamp, replay from empty,
skip cycles. The real engine must equal it for every delivery order. Mutation checks:
removing the cycle check fails 3 tests; removing undo/redo (apply in arrival order, the
naive approach) fails 5, including the fuzz and order-independence properties.

## D050 — A product shell: homepage, dashboard, board (M10)
Feedback after M9: the engine was deep but the product felt thin: one screen, no home, no
way to find a board again. The app is now three routes (`/`, `/boards`, `/b/:id`) on a
40-line router (no library for three routes). Each page is its own lazy chunk, so the
homepage doesn't download PixiJS or the CRDT engine. Old `/?doc=` links still open their
board. The dashboard lists boards from a per-device registry in localStorage (name, size,
an SVG thumbnail rendered by the same code as export). The boards themselves live in
IndexedDB and on the server, so losing the registry loses shortcuts, never data.

## D051 — The board's name is a property map that is never a shape
Titles must sync (rename on one screen, see it everywhere) and merge like everything else.
Rather than a new CRDT or message type, the title is an LWW key in a property map under a
reserved id (`__meta__`) that is never attached to the tree, so `shapes()` can't see it,
undo doesn't track it, and every existing sync, storage and snapshot path carries it
for free. Tested: it syncs, it's capped, it never shows up as a shape.

## D052 — Connectors attach by id and are routed when drawn
An arrow stores `from`/`to` shape ids plus free endpoints (normalized to its box). Where an
attached end actually is gets computed at render time from the shape it points at: on its
outline (rectangle, ellipse or diamond, rotation included), aimed at the other end. So
moving a shape never writes to its arrows: no write amplification, and no conflict when
one person moves a shape while another edits the arrow. Deleting a shape deletes the
arrows attached to it in the same undo step. Rejected: storing endpoint coordinates and
updating them on every move (N extra writes per drag frame, and concurrent moves of the two
ends would fight over one value).

## D053 — New shape properties are optional LWW keys with an explicit "empty"
rotation, points, from, to and author are optional. Restoring an old version must clear a
property added since, but an LWW map can't delete a key, so each optional key has an
"empty" value (`""` or `0`) that reads back as absent. `restoreTo` writes the empty value
when the version didn't have the key. Old documents need no migration: a missing key and
an empty one read the same.

## D054 — Frames contain by geometry, not by tree parent
Dragging a frame moves whatever sits inside it when the drag starts. The move tree could
nest shapes under frames, but then every drop onto or off a frame would be a reparent,
concurrent reparents would need a policy, and z-order would become per-frame. Spatial
containment gives the behavior people expect with none of that. Frames are hit only on
their title and border, so you can still marquee-select inside one, and they're sent to
the back when created so they never cover their contents.

## D055 — Presence grew optional fields behind a flag byte
Follow mode needs each person's visible rectangle; cursor chat and reactions need short
ephemeral payloads. They ride on presence (never stored), appended after the existing
record behind one flag byte, so an older reader stops before them. A reaction carries a
counter so the same emoji twice still shows twice, and a reaction from someone you've only
just met isn't replayed. Following eases your camera toward their view every frame and
stops the moment you pan or zoom yourself.

## D056 — Share links are minted by the server, never escalate, and say when they're not enforced
`POST /share` returns a token for one document and role, only to a caller holding an
EDITOR token for that document, and never past the caller's own expiry. A viewer can't
mint an editor link. On a server without `AUTH_SECRET` (dev mode) there is nothing to
enforce, so the view link only locks this app's UI, and the share dialog says exactly that
instead of implying security it doesn't have.

## D057 — Export is drawn from the document, not screenshotted
SVG export walks the shapes and writes vector elements (rotation, attached arrows and
labels included); PNG rasterizes that SVG at 2×; PDF prints it. A screenshot would only
cover what's on screen, at screen resolution, with selection handles in it. The same
function draws the dashboard thumbnails, with labels off.

## D058 — Diagrams: lenient edge ends, and mind maps as a tree (found by evaluating the real model)
The first diagram design asked for `nodes` + `edges` for both flowcharts and mind maps.
The real-model eval (`pnpm --filter @canvas/ai eval:diagram`, gemma3:4b) showed two
failures unit tests couldn't: the model often wires edges by a node's *label* instead of its
id (PR flowchart: 15 items rejected, 3 nodes left unconnected), and for mind maps it lost
track of ids entirely (3 nodes, 0 usable edges). Fixes: an edge end resolves to an exact id
or, failing that, the node whose label matches; and mind maps use a nested schema
(center → branches → ideas) whose edges the reader creates itself, so they can't be
mis-wired. After: PR flowchart 13 nodes / 13 edges / 0 unconnected; mind maps 17 nodes /
16 edges / 0 rejected.

## D059 — The homepage story is a pure function of scroll position
The 3D homepage (Three.js via React Three Fiber, bloom/vignette post-processing) is driven
by one number: scroll progress in chapter units, read from GSAP ScrollTrigger and smoothed
by Lenis. Every note, cursor, connector, camera pose and effect is a pure function of that
number (`pages/home/story.ts`), so scrolling backwards replays the story in reverse and
nothing depends on scroll speed or history. The scene is its own lazy chunk (~305 kB gzip)
loaded after the hero text is on screen; without WebGL the page shows a gradient instead.

## D060 — Votes are one LWW key per voter, the timer is board meta
A shared vote counter would lose votes when two people vote at once (last writer wins).
Each voter writes their own key on the shape (`v:<voter>`), so concurrent votes all
count and the badge is just the number of keys set to 1. The shared countdown is three
numbers in the board's metadata map (end time, total, paused remainder), so every
client renders the same clock without a timer service on the server.

## D061 — Present mode, spotlight and laser ride on presence
Presenting turns frames into slides and flies the camera between them (an arcing flight
that pulls back mid-way). Spotlight and laser are two flag bits in presence (D055), so
"everyone follow me" and the red trail need no new message types and vanish when the
presenter disconnects. A follower who moves their own view stops following.

## D062 — The simulated team works in its own space, on its own content
The first version had eight bots doing random things all over the board: dragging the
user's notes, wiring connectors between unrelated shapes, voting on everything. On a real
board (a flowchart plus a mind map) it made a mess within minutes and never finished.
Rebuilt as a short, scripted team session with one hard rule: bots only touch what they
created, inside their own frame, placed in empty space beside the board. The session has
phases (the local AI writes themed ideas → bots write them as notes → sort them into
columns → dot-vote → the winner is highlighted) and then ends; a session bar shows the
phase and progress, and "Remove" deletes the frame and its notes in one step. Tested: the
user's shapes are byte-for-byte unchanged after a full session, every session shape is
inside the frame, and Remove restores the original board. Bots still go through the
editor and Peers like real collaborators, so their work syncs to other tabs.

## D063 — Flowcharts reorder layers to minimize crossing arrows; AI results go in free space
Flowchart layers were stacked in the order the model wrote nodes, so arrows often crossed.
Each layer is now sorted by the average position of its neighbours (the barycenter
heuristic), sweeping down and up and keeping the ordering with the fewest crossings, so it
never gets worse. AI results (boards, diagrams) now go to empty space to the right of
everything on the board, with the camera flying there first, instead of on top of what's
in view; the AI panel's result card can jump back to the result or undo the run.

## D064 — The board is laid out like a pro editor
Floating panels over a full-screen canvas hid most of what the app can do. The board is
now a header (title, sync, people, Present, Share, export), a left sidebar (Pages = every
frame, Layers = every shape with search, Templates) and a right panel with two tabs:
Design (exact color, X/Y/W/H, rotation, text, chart type, arrange, actions) and AI. The
canvas fills the space between and resizes with the panels (a ResizeObserver tells Pixi);
overlays that track the canvas (text editing, cursor chat, 3D views) live inside the
canvas area so their coordinates stay right. Present mode hides all of it.

## D065 — Charts and 3D scenes are JSON specs, validated twice, drawn from one source
Two new shape kinds store a spec in a `data` property: `chart` (bar, line, area, pie,
donut, funnel) and `scene3d` (primitives with color, position, size and motion). The AI's
schema constrains the output, and the app validates and clamps it again before drawing,
because the spec is shared document data any client could write. Charts are drawn as SVG
and rasterized into a texture for the canvas, and export embeds the same SVG, so the two
can't drift apart. 3D scenes draw a card on the canvas with a live Three.js view floating
over it (at most four at once, since each is a WebGL context); double-click to orbit.
Model quirks fixed in the validator rather than in prompts: a glowing object never orbits
(models made the sun circle the planets), and a long unit moves into the note so every
number stays short.

## D066 — Model choice is the user's, and the trade-off is measured
On this laptop (16 GB RAM, 4 GB GPU) gemma4:26b can't load at all, qwen3:8b gives better
answers at about 2 tokens/s, and gemma3:4b runs at about 12 tokens/s. The AI panel lists
installed models (best first, too-large ones flagged) and remembers the choice. Reasoning
models are asked not to think out loud (`think: false`): with a fixed output schema,
the hidden reasoning costs minutes and adds nothing. The context window is 4096 tokens to
keep memory use within a laptop's budget.

## D067 — Slides and charts are designed SVG, not assembled from shapes
AI decks used to be built from canvas primitives (text boxes, colored rects), which made
them look like sticky notes. A new `slide` shape kind stores a slide spec (theme, layout and
content) and `slides.ts` draws it the way a design tool would: six themes (midnight, aurora,
sunset, paper, ocean, noir), nine layouts (title, agenda, cards, stats, chart, quote,
timeline, compare, closing), gradients, real typography, numbering and a footer. Charts got
the same treatment: KPI tiles, an insight callout, smooth curves, highlighted leaders and
nine types (adding ranking bars, stacked bars and radar). Text is measured with a fixed
width table, not the DOM, so the canvas texture, export and tests agree exactly. Designs use
system fonts only: an SVG drawn as an image can't load the page's web fonts, and the live
overlay (D068) must match the still texture. The trade-off: a slide is edited as a whole
(theme in the Design tab, content by asking again), not box by box.

## D068 — Build-in animation is the same SVG, laid over the canvas for a few seconds
The canvas shows designed shapes as a still texture. When one appears, or Present mode lands
on it, `Reveal.tsx` lays the identical SVG over it as live DOM for about three seconds, and
CSS animates the parts tagged in the markup (`a-grow` bars, `a-draw` lines, `a-up` cards).
Then the overlay goes and the still is the same picture. This gives motion without
animating thousands of Pixi objects, and the animation can never disagree with the result.

## D069 — 3D scenes are composed by code after the model writes them
A small local model writes 3D specs with every object at the origin, 30 m towers and a
10 cm drone. Prompting alone didn't fix that, so `compose()` makes any spec read well:
rescale so the largest object is about 6 m, fix model proportions (towers taller than wide,
round trees, puffy clouds), put things on the ground, lift flyers above the rooftops, push
footprints apart, route orbits around what they circle, and add a ground. It runs in the
parser, so every viewer sees the same scene. Ready-made models (planet, tree, building,
rocket, car, server and more) and real lighting (sky, sunset, night, studio; reflections
from light panels, bloom) do the rest. No assets are downloaded.

## D070 — qwen3:4b is the default model; decks get today's date
qwen3:4b runs at about 19 tokens/s here (12 when its output is long), against 2 for
qwen3:8b, and its schema-constrained output is good enough for every mode: a chart takes
about 30 s, an 8-slide deck about 2.5 minutes. Prompts now state today's date, since models
otherwise date roadmaps in their training year.

## D071 — Studio: designed shapes are edited as forms, with a live preview
A slide or chart is one designed shape (D067), so it can't be edited box by box on the
canvas. Double-clicking it opens Studio: the real design, live, on the left (with its
build-in animation), and every field on the right: layout (shown as live thumbnails of
this slide's own content in all 14 layouts), theme (for one slide or the whole deck),
text, items, stats, columns, axes, and for charts a data grid with spreadsheet paste,
sorting and KPIs worked out from the data. Edits save as you type into the shared spec, so
collaborators see them live, and one Studio session undoes as one step. The AI is one
instruction away ("make it punchier", "show it as a donut"): it rewrites the spec, and the
app validates the result like any other.

## D072 — Decks stream: outline first, then each slide in its own request
One request for a whole deck kept people waiting and squeezed every slide into one answer.
Now the outline streams: each slide appears as a placeholder the moment its line is
planned (about 5 s on this laptop). Once the outline is complete, each slide is written in
its own request with the whole storyline as context (writing during the outline only slowed
the outline down). With Ollama's default of one request at a time the
total is about the same as before (~150 s for 8 slides); with `OLLAMA_NUM_PARALLEL=2` two
slides are written at once. A slide whose layout comes back empty becomes a bold statement
slide instead of a broken one.

## D073 — Templates are data, generated from a small kit
48 templates in 8 categories (presentations, dashboards, planning, strategy, diagrams,
workshops, 3D, education) are built from a handful of helpers in `template-kit.ts` (decks,
chart grids, labeled blocks, trees, columns), so each one is a short description of content
rather than hand-placed coordinates. A test builds every template and checks that keys are
unique, arrows point at real shapes, and every slide and chart parses.

## D074 — An Insert panel for designed things, no AI needed
Charts, slides and 3D scenes could only come from the AI. The Insert tab adds any of the 14
slide layouts (in any of 10 themes), 9 chart types or 6 3D presets with sample content,
placed in free space and selected, ready for Studio.

## D075 — The demo video is recorded by a script, with nothing to install
`scripts/record-demo.mjs` drives Chrome over the DevTools protocol (Node's built-in
WebSocket), captures frames with `Page.startScreencast`, and encodes them inside Chrome with
canvas + MediaRecorder, so there's no ffmpeg or Playwright dependency. The merge scene's
split-screen page is served by intercepting one URL on the app's own origin, so it can
reach both editors without adding a page to the app.

## D076 — 3D scenes are explorable, and edits go back into the spec
The 3D view's canvas took pointer events by default, so double-clicks never reached the
board and scenes could not be opened at all. Now the 3D canvas only takes the pointer while
exploring. Explore mode orbits, zooms and pans (mouse or touch); clicking an object flies the
camera to it and opens a card to rename, recolor, resize, change its motion or glow,
duplicate or delete it; dragging a selected object moves it along the ground (an orbiting
one changes its orbit radius); objects can be added from a palette; the animation can be
paused; the view can be reset or made fullscreen. Every change is written back into the
scene spec, so it's shared, undoable and survives reloads. Fullscreen pins the same element
to the window rather than moving it elsewhere in the page: moving it tore down the 3D
labels mid-render and broke picking. Phones always explore fullscreen.

## D077 — Slide text is edited where it's drawn
Every piece of text a slide design draws carries the path of the field it shows
(`data-f="items.2.text"`). Double-clicking a slide lays the same design over the canvas,
live: hovering outlines what's editable, clicking opens a text box exactly over that text
in its size, weight and alignment, and Enter writes the field back into the spec (Shift+Enter
for a new line, Esc to cancel). A new title also renames the slide's frame. A test renders
every layout and checks each tagged field exists in the spec. Studio stays one click away
for layout, theme and structure.

## D078 — Phones get a phone layout, and real touch gestures
On narrow screens the side panels become drawers over the canvas (closed by default, with a
backdrop) instead of shrinking it, the header drops secondary controls, the dock scrolls,
an AI button floats above it, Studio and the template gallery go full-screen and stack, and
the homepage gallery centres the panel in focus at any width. The canvas understands
touch: two fingers pinch to zoom and pan, one finger on empty space pans like a map, and a
double-tap acts as a double-click.

## D079 — Photos become boards by asking a vision model, then checking its colors
A local vision model (gemma3:4b) is asked for every note, box, arrow and group with its
position in percent and a schema-constrained JSON reply; `cleanVision` validates all of it
(bounded counts, de-duplicated ids, links only between known items). Small models misjudge
colors and call sticky notes "text", so the board samples the photo's pixels inside each
box, compares them with the paper/board color around it, and picks the nearest note color.
That made colors exact where the model alone got them mostly wrong.

## D080 — Illustrations are art-directed, not drawn
A 4B model can't place coordinates well enough to draw: freehand SVG took minutes and came
out as noise. Instead the model picks a background, palette, caption and a handful of icons
from a hand-drawn kit of 30, and `composeArt` does the layout (biggest item as the centered
hero, sky things up top, props on the ground, duplicates dropped except decor). ~35 s, and
it always looks finished. Paths and colors from the model are still whitelisted.

## D081 — Branches merge by diff against a remembered base
Branching copies the board and stores the base snapshot locally. Merging computes, per
shape and per property, what the branch changed relative to that base, and applies only
that to the original. Edits others made to the original meanwhile survive; when both
changed the same property, the branch wins (it's the explicit action). It needs no server
support and works offline.

## D082 — Calls are a mesh over a new SIGNAL message
Protocol v4 adds SIGNAL: opaque bytes from one client to one other client in the same
document, stamped by the server with the sender's id (so it can't be spoofed), routed
locally or over the bus to another instance, rate-limited, never stored. WebRTC setup rides
on it; media goes browser to browser. Who's in the call is a presence flag, so there's no
join handshake, and the smaller client id makes the offer so two peers never collide. A
mesh suits the handful of people around one board; an SFU would be the next step for big
calls. No STUN/TURN servers are contacted unless configured.

## D083 — Comment replies are separate keys
A thread stored as one JSON value would lose a reply whenever two people answered at once
(last writer wins). Each reply is its own property (`r:<time>-<author>`), like votes, so
concurrent replies all land and a delete is writing "". Replies aren't in undo: you delete
your message, you don't undo someone else's. @mentions match known names at word starts.

## D084 — Decks leave the board as images
PowerPoint and video exports render each frame exactly as it looks on the board (the same
SVG the canvas uses) at 1920 px, then pack them: one picture per slide plus speaker notes
for PowerPoint (pptxgenjs, loaded on demand), a gentle push-in and crossfade per slide for
video (MediaRecorder). Editable PowerPoint text would need every slide layout re-expressed
in PowerPoint's model; fidelity was the priority.

## D085 — The app installs, and the service worker stays out of the way
A manifest, icons and a service worker make Tandem installable. The worker only touches
same-origin GETs (never the sync socket or the local AI): pages are network-first with the
cached shell as fallback, hashed assets cache-first. It's registered only in production
builds, so dev's live reload never fights a cache.

## D086 — Queued offline edits are merged before they're sent
A 10-second offline drag queues ~200 property updates (one per 50 ms flush). On reconnect
the client merges consecutive unsent property-only deltas, keeping the latest value per
shape and property, into one delta under the last item's sequence number, and replaces
them in IndexedDB in one transaction. Tree moves and text edits are never merged and act
as barriers. The server accepts the gap in sequence numbers. 200 deltas become 1.

## D087 — An R-tree indexes the scene, and the renderer culls
Hit-testing, box selection and snapping were linear scans. The scene now keeps an R-tree
of each shape's visual (rotated) bounds; queries return candidates, sorted back to front
for hit-testing. Arrows are re-indexed when the shapes they connect move. The renderer
only updates and shows nodes inside the viewport (plus a margin), so work tracks what's
on screen, not the board's size.

## D088 — Peers sync directly, but the server stays the record
Deltas also go peer to peer over WebRTC data channels (signalled through SIGNAL). The
receiving browser validates them exactly as the server does and drops edits from anyone
the server says is a viewer (the server attests each client's role). Direct deltas update
the document but never the server cursor: only the server's ordered DELTA does, and the
copy that arrives that way later is a harmless duplicate. Tested against a simulated mesh
that drops, delays and reorders.

## D089 — Garbage collection waits for every device that might come back
Each device holds a lease (cursor + version vector), stored with the document, renewed
while connected and valid 7 days after it leaves. The server compacts up to the stable
horizon across active leases only, on a timer. A device returning after its lease expired
gets RESET_REQUIRED (protocol v5): it reloads from the compacted snapshot and its pending
edits are re-applied on top, so nothing that was collected comes back. Deleted text
characters are only dropped with their shape, so caret and format anchors stay valid.

## D090 — Carets are anchored to characters, resolved where they're shown
A caret travels in presence as the CharId of the character before it, never as an index:
an index goes stale as soon as someone types earlier in the text. The worker (which holds
the text CRDT) turns my index into an anchor on the way out and others' anchors into
indexes on the way in, and re-resolves them after every edit. Inside an open text box a
see-through copy of the box places each caret exactly; elsewhere a "… is typing" flag
marks the shape.

## D091 — Formatting is Peritext-style marks on character ranges
Bold, italic and code are marks anchored to CharIds with their own timestamps, so they
survive concurrent inserts at their edges and merge without conflicts. Formatted labels
render through Pixi HTMLText (plain ones keep the faster Text), and SVG export writes
styled runs.

## D092 — Private boards: encrypted in the browser, recognised from the log
Opt-in: the key (AES-GCM-256) is generated in the browser and kept in the URL fragment,
which is never sent. Each delta gets a fresh 96-bit IV, and the document id and sequence
number are bound in as additional data, so ciphertext can't be replayed or moved to
another board. The server stores opaque bytes, so it can't validate, snapshot, compact or
serve history for these boards; clients validate after decrypting and drop garbage. The
server decides a board is private from its stored log (is the newest delta ciphertext?),
not from whoever connects first, so a restart, an evicted room or another instance can't
let a keyless client in. Limits: a leaked link can't be revoked (make a new board), and
each device keeps its own decrypted copy for offline use.

## D093 — Browser tests drive the deployed shape of the app
Playwright runs real browsers against the production build, served the way it's deployed:
one Node process serving the web app and sync on one origin. The tests cover what unit tests
can't see: two people editing one board through the UI, edits made with the app's offline
switch merging on reconnect, a board replayed from the server, and a private board that
opens with its key and refuses a link without it. They read state through the editor's
debug hook rather than pixels, so they don't break on visual changes. CI runs them with
Postgres and Redis jobs alongside. Writing them caught two real bugs: placing a note or text
with the mouse closed its text box at once (the same press moved focus to the canvas), and
any change on the board while a new label was open could reset the typed text to the saved,
still-blank label. The open box now takes the board's text only when that text itself
changed and isn't an echo of my own live save.

## D094 — Remote edits glide, and the server relays before bookkeeping
Two devices on one board felt laggy for three reasons, each fixed separately. (1) Someone
else's drag arrives in network-sized bursts and was drawn by snapping, so it stuttered: the
scene now marks shapes changed by a remote patch, and the renderer glides them to the new
pose over 120 ms, restarting from wherever they are, so a burst stream reads as motion. My
own edits and fresh loads still apply instantly. (2) After storing a batch, the server
awaited a snapshot (replaying the log) and a lease write per device (rebuilding a version
vector) before it could take the next batch; that bookkeeping now runs on a coalesced
per-document background queue, and GC and shutdown wait for it. (3) Peer-to-peer links had
no ICE servers, so only same-network devices ever connected directly; public STUN is now
the default (VITE_ICE_SERVERS still overrides, for TURN). Distance to the server is the
remaining cost: host it in the region nearest its users.

## D095 — A phone layout for the board
Below 768 px the dock is one row that fits (select, hand, note, pen, text, undo, redo) and
More opens a labelled sheet with every other tool, reactions and actions; nothing hides
off-screen in an unmarked scroll. The empty-board card becomes a slim strip above the dock
so the canvas stays tappable. Holding a finger on a shape opens its menu (iOS fires no
contextmenu), and the inspector shows gestures instead of keyboard shortcuts on touch
screens. Playwright runs these on an emulated iPhone in CI.

## D096 — 3D, voice and calls fail visibly, not silently
3D shows a message when WebGL is off and offers "tap to redraw" when the GPU drops the
context (phones do under memory pressure); phones render without shadow maps at a lower
pixel ratio. Voice checks that the local AI is reachable before listening, rather than
failing after you've spoken. Calls retry once with an ICE restart (networks change) and
then say a participant can't be reached, instead of "Connecting…" forever. The renderer's
pure logic (poses, tweens, culling, grid, pen paths) moved to render-math.ts with tests.

## D097 — Hosted AI through the sync server, speaking Ollama's protocol
The AI ran only where Ollama runs, so phones and the deployed site had none. The sync
server now offers the same two endpoints the app already calls (/api/tags, streaming
/api/chat) under /ai, backed by any OpenAI-compatible provider (Groq's free tier by default).
It translates messages (images become content parts), asks for JSON in words plus JSON
mode (not every provider supports schemas), and streams the reply back as NDJSON, so every
AI feature works unchanged. The key never reaches the browser; each visitor is rate limited
per minute and per day, and an aborted request stops the upstream one. The browser uses
local Ollama when it answers, else the hosted model, chosen by the model name ("hosted:").

## D098 — TURN logins come from the server at runtime
Some mobile networks block every direct path, so calls between those phones need a relay.
A TURN login can't be baked into a public web app, so GET /ice returns STUN plus TURN:
short-lived logins generated through Cloudflare's TURN API (cached for an hour) or a fixed
TURN service from the environment, and STUN alone when neither is set or the API fails.

## D099 — Media and AI are tested end to end
Browser tests now hold a real two-person video call (Chrome's fake camera and microphone)
and check each side plays the other's video and that leaving ends it; render the 3D
template and check WebGL is alive and something is drawn; and run a voice command through
the server's hosted AI against a fake provider, with no Ollama, ending in notes on the
board. Unit tests cover voice and meeting parsing, 3D spec validation (every preset),
the AI proxy's translation and rate limits, ICE loading and Cloudflare TURN caching.


## D100 — The demo video is recorded from the real app, by script
A product video goes stale the day the app changes, so it is built, not filmed:
- Playwright drives Chrome against the live site like a person would, with eased mouse moves, human-paced typing and a visible cursor.
- Chrome's screencast captures 1080p frames, and scenes mark where to cut a wait or line up the voice.
- A Python editor does the cuts, layouts, chapter titles, word-timed subtitles, music and mix.
- The narration uses Microsoft's neural voices, which are free and sound natural.

Only the microphone and the webcams are stand-ins. Everything on screen, the AI's answers included, is the app's real output, so `apps/e2e/demo` can remake the video after any change. The static server streams media in byte ranges, which seeking and Safari need. The service worker leaves `/demo/` alone, because the Cache API can't store partial responses.

The first cut looked choppy. Chrome's screencast sends a frame only when it can, and under load that dropped to 8 frames a second in the call scene. Waits squeezed tenfold also looked like jumps. The fixes:
- **Capture:** frames are acknowledged before they are saved, so Chrome never waits on the disk.
- **Edit:** frames that arrive late during motion are blended with the next one.
- **Cuts:** a cut or a long wait inside a scene becomes a half-second dissolve.
- **Titles:** the title and feature cards use only Web Animations. They are paused and stepped frame by frame, then screenshotted, so they are perfectly smooth.

Each feature opens with a "Main feature 03 / 09" card, timed to the beat of the music. Under the card, the outgoing scene pushes in and sinks into a blurred brand veil, then the next one comes into focus. The music is a licensed Mixkit track. It is downloaded for the build, not kept in the repo.

The third cut moved the "camera work" into the editor, so it can be redone without re-recording. Each recording logs its input and where things are at the key moments. From that log the editor:
- frames each scene as a floating browser window, and moves a camera that follows the clicks and typing;
- draws the cursor itself, so it moves smoothly even when Chrome's frames don't;
- adds the effects on top, and times the sound effects to the clicks and keys.

Viewers called that cut "stuck". The frames were smooth, but 42% of the running time had no motion at all: the UI sat idle while the narrator spoke, and the camera only moved on clicks. Fixed in the editor, not by re-recording:
- the camera also frames whatever is changing on screen (found by diffing the recorded frames), so a transcript filling in or notes arriving gets a push-in;
- a slow push runs under every scene, including the title cards;
- long waits whose middle never changes, such as the AI's "Thinking…", become jump cuts, not cross-fades, which only double-exposed the before and after;
- footage runs on past a scene's end mark instead of freezing on its last frame.

The capture stays at 1.2× pixel density: more density costs frames (1.6× gave 25 fps), and the window frame leaves room to zoom about 14% with no loss. For the landing page, the build also writes the chapters, Hindi subtitles, a 720p copy and a WebM for phones, and a silent loop that plays until someone presses play.

## D101 — Accounts are optional, and the link still works
Tandem started as "the link is the key", and that stays the default: a guest can open, edit and share a board with no account, offline included. Accounts add three things on top: your board list on every device, your name on your cursor, and control over who may open boards you own.
- **Better Auth**, on the sync server. It is open source and stores users and sessions in the same Neon Postgres, so there's no second service to pay for or trust. Email + password, Google and GitHub; each sign-in method appears only when its keys are set, and the whole feature is off without `BETTER_AUTH_SECRET`.
- **Access is checked where the data flows.** The WebSocket upgrade carries the session cookie, and HELLO waits for the access check before joining the room. Owner and invited members get their role. Everyone else gets the board's general-access rule: edit, view or none. A board nobody owns stays open, exactly as before. A change of access re-checks the room's open connections at once, so a removed person is cut off, not just refused next time.
- **New boards are owned by whoever creates them, signed in**, with general access left at "anyone with the link can edit", so nothing changes until the owner tightens it. Signed `?token=` links (D041) still work and win when present.
- **My boards** syncs the dashboard's list (title, size, star, thumbnail), not the boards themselves: those already sync by id. The first sign-in on a device uploads that device's boards once; after that a board missing from the account was removed on purpose.
- **Safety:** cookies are same-site; account writes refuse cross-site requests; bodies are capped at 100 KB; private (E2EE) boards keep their key in the link, so ownership controls who connects, never who can read.

## D102 — Two people typing in one note keep both their words
Notes were already backed by the Fugue text CRDT, but the note editor sent its whole text, and the document diffed that against the note's latest text. Letters someone else typed in the ~150 ms since the box last refreshed looked like deletions, so the last writer erased them.

Now each edit says what it started from. The document diffs that base against the editor's text, which is the editor's own change. It replays that change on top of the current text:
- Their insert always survives. A delete around it is split into the part on each side.
- An ambiguous change ("two " or " two" out of "one two three") slides to the spot clear of the other person's edit.
- The open text box merges incoming text the same way, so letters not yet sent aren't lost, and carets shift past text inserted before them.

A property test checks thousands of random triples, and an e2e test has two browsers type into one note at once. It fails on the old code.

## D103 — Text stays sharp when zoomed in
Labels are drawn into textures at 2 px per world unit, so they blurred past 2× zoom. MSDF fonts would fix that at any zoom, but they would mean a font atlas, a shader and a different look for emoji and rich text. Instead, once the camera rests (160 ms), the labels on screen are redrawn at the zoom's resolution. It moves in steps (2, 3, 4, 6, 8, 12), so small zooms redraw nothing, and each texture is capped at 4096 px. Shapes that scroll into view catch up as they mount. Zooming back out lowers the resolution again, which frees the memory.

