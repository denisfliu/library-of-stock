# Online rooms — design notes (July 2026)

**Current design (Dec 2026): server-authoritative, named rooms** — see the
section at the end. The sections between describe the July design and the
host-run v1 it replaced.

Status: **promoted into qb-scorekeeper v1** (July 18, 2026 — see
`docs/scorekeeper.md`, which supersedes this doc's framing but keeps its
architecture verbatim: DO-per-room on the existing Worker, clock protocol,
server-side checker). Kept as the detailed reference for the room-server
internals.

**Reader rooms v1 BUILT (Nov 2026)** — the reader's Multiplayer pill. It
reuses the qb-scorekeeper room server rather than building the DO below:
the relay is payload-blind, so the reader is its third consumer (after
qb-scorekeeper and consensus-scorekeeper). Like scorekeeper v1 it is
host-authoritative: the hosting reader picks questions from its own queue,
runs the checker, keeps scores and broadcasts snapshots; every client
renders from snapshots and derives the reveal from `{t0, u0, wpm}` on a
synced server clock (the clock protocol below, as designed). The host also
plays: it holds a player socket and buzzes through the same arbitration.
The one server change was additive — a buzz may carry the buzzer's
reveal-unit position `u`, relayed on `buzz_pending`/`buzz` so a power is
credited where the buzzer saw the text (the host clamps it to a window
behind its own clock), and the room pauses and resumes there. Client: `lib/js/reader_room.js` + the "multiplayer
rooms" block of `lib/js/reader.js`; tests `tests/reader_rooms/`. Still
open from this doc: server-authoritative grading / host migration (closing
the host tab ends the room) and sentence-streamed text (anti-cheat).

## Why the pieces already line up

- The Cloudflare stack is deployed (`sync/` Worker + D1) and the reader's
  auth is a stateless HMAC session token — verifiable inside any Worker or
  Durable Object with the same `SESSION_SECRET`, so signed-in users carry
  identity into rooms for free.
- qbreader's answer checker is vendored client-side
  (`lib/js/answer_checker.js`, plain JS) — it runs unchanged server-side,
  making verdicts server-authoritative.
- The reveal engine is a **deterministic function of elapsed time**: given
  the question text, `buildUnits` + `slowSpans` + a wpm rate, the current
  word index is computable from a start timestamp. That makes the clock
  protocol cheap (no per-word streaming).

## Architecture: one Durable Object per room

Extend the existing `los-sync` Worker rather than deploying something new.
SQLite-backed Durable Objects are on the Workers **Free** plan; the
WebSocket Hibernation API keeps idle rooms free.

- **Lobby routes** in `sync/worker.js`: `POST /rooms` (create → short room
  code), `GET /rooms/:code/ws` (WebSocket upgrade, routed to that room's
  DO). Guests get ephemeral names; signed-in users present their existing
  bearer token.
- **Room DO** owns: player roster, host-controlled filters, the question
  queue, the reading clock, buzz arbitration, lockouts, scores,
  end-of-question flow. It draws questions the same way the client does —
  bind the R2 bucket and read `catalog.json` + set shards directly.
- **Server-side grading** with the vendored checker; the reader's
  self-grade override becomes a host override.

## Clock + buzz protocol

- DO broadcasts `{doc, startedAt, msPerWord}`; every client runs its
  existing local reveal loop anchored to that timestamp. Late join /
  reconnect = recompute the index from the clock.
- Buzz: client sends `{buzz, myWordIdx}`. DO takes first arrival, clamps
  the claimed index against its own clock (anti-cheat), broadcasts "X
  buzzed at word N, clock paused", locks others out. Standard rules:
  wrong answer → that player locked for the question, reading resumes;
  all buzzers exhausted or time up → dead.
- First-arrival arbitration slightly favors low ping — same as qbreader,
  fine at friends scale.
- Caveat: clients hold the full doc from question start, so devtools can
  read ahead. Hardening = DO streams sentence-by-sentence. Skip for v1.

## Client work (largest chunk)

`lib/js/reader.js` is a single-player state machine (`phase` driven by
local events). Room mode = same phases driven by DO messages. Rendering
(`renderQText`, sentence splitting, score-clue pacing, judge panel) is
reusable. New UI: create/join with room code, player list + live
scoreboard, "X buzzed" state, host controls (skip/pause/filters), maybe
chat. Each player's own results still append to the normal attempts log,
so personal stats + sync keep working.

## Work breakdown

1. **Protocol doc first** — message types + state diagram; pins down both
   the DO and the client refactor.
2. **Room DO + lobby routes** — game-logic core, ~500-800 lines incl.
   buzz/lockout/scoring rules; R2 binding + `wrangler.toml` DO migration.
3. **Client room mode** — state machine refactor + room UI.
4. **Edge cases** — reconnects, host disconnect/migration, mid-question
   joins, clock resume after wrong buzzes. This is where the time goes;
   qbreader's multiplayer (open source) is the reference for the rules
   matrix.

Cost: effectively $0 at friends scale (free-plan DOs + hibernation);
$5/mo Workers Paid is the escape hatch.

## Responsiveness + buzz flow (Nov 5, 2026)

Measured against the live room server in a two-browser Playwright run;
the simulated-server harness (`tests/reader_rooms/`) pins each down.

- **Start of a question**: the host used to wait a fixed 1.2 s
  (`ROOM_LEAD_MS`) so guests could fetch the shard, then started the
  reveal a fixed 300 ms ahead. Now each guest, once it has prefetched the
  snapshot's `next` question, tells the host
  (`{t:'request', data:{op:'preloaded', id, rtt}}`), so a Next press
  starts reading at once; a question nobody preloaded waits for
  `op:'ready'` acks instead, with 1.2 s as the cap (`roomHostMaybeStart`).
  The reveal's t0 lead is sized from the clock-sync round trips the
  players report: host one-way + slowest player one-way + 60 ms
  (`roomStartLead`, 300 ms cap when a latency is unknown). Live server,
  two browsers: Next/skip → first word 1.75 s → ~0.33 s (first question
  of a session ~0.7 s: nothing preloaded yet). What's left is the press
  reaching the host and the snapshot coming back (two relay hops), the
  jitter allowance, and the first word's own duration (same as solo).
- **Word timing**: the reveal followed a 50 ms polling frame, so each
  word showed up to 50 ms late by a varying amount (stutter next to solo
  play's exact per-word timer). `roomArmStep` now also wakes exactly
  when the next unit is due on the room clock.
- **Answer → verdict** is two relay hops (buzzer → host → everyone),
  inherent to host-authoritative grading; ~0.25 s at 60 ms one-way.
- **Buzz list**: the buzz lines stay under the question until the next
  one (judged lines included), so nothing jumps when a buzz is judged.
- **Time-out** judges what the buzzer had typed (their live typing
  text; a flush just before the deadline), as qbreader does, not a blank.
- **Skip** is disabled while someone is answering (button, guest
  request, and host-side guard).

## Where a buzz stops the text (Dec 3, 2026)

Players saw words appear after a buzz, two ways. The buzzer's screen
stopped at the press, but the server's `buzz_pending` echo (one round
trip later) recomputed the position from the clock and added the words
read in between. And the host paused the room at its own clock position
when the buzz reached it (`pausedAt = hu`), so the buzzed snapshot moved
every screen, the buzzer's included, a word or two past the buzz, and a
wrong answer resumed from there. Two browsers at 80 ms one-way: buzz at
17 words, word 18 appears, resume starts at 19.

Now the room pauses at the buzz point itself (`pausedAt = buzzU`, the
buzzer's clamped claim; read-aloud resumes from the start of the word
the buzz cut into). Every client stops on `buzz_pending` where its screen
already is, holds that across unrelated snapshots (a settings change used
to restart the reveal under an in-flight buzz) until the host's buzzed
snapshot, and never takes back words it showed (`roomHold`/`roomReveal`):
a player the buzz reached a moment late keeps the extra word, and the
resumed reading catches up to them. That last gap (a buzz takes one-way
latency to reach other players) is inherent to reading on every screen at
once; qbreader has the same one. Clients reveal nothing until their clock
has synced, so a late joiner with a skewed clock no longer flashes the whole
question. `tests/reader_rooms/` pins the buzzer's screen, the pause and
resume points, no-shrink, and the hold.

## Server-authoritative rooms (Dec 3, 2026)

The game moved off the host's tab onto its own Durable Object
(`rooms/worker.mjs` + `rooms/game.mjs`, the `los-rooms` Worker), and rooms
are named by URL (`reader.html?room=study-hall`; opening a name joins it,
or starts it). Nobody hosts: players come and go and the room carries on.
The layout follows qbreader's: one feed under the question, newest on top
(chat, joins, "X buzzed", buzz lines with the answer typed live and a
Correct/Incorrect badge, "X correctly answered for 15 points", settings
changes, pauses, overrides, and each finished question as a collapsed
card), and a tenths countdown above the players table while someone answers
or the buzz window runs. A prompt now starts a fresh 10 s (qbreader).
The controls are qbreader's classic row above the question (Start / Skip /
Next in one button, Pause, Chat, and Buzz on the right), with the answer
and chat boxes opening right under it; phones keep the bottom bar, with a
Chat button in place of Previous. A skipped question doesn't count as
played, but a neg made before the skip stands (in the table and in the
negger's own stats), so skipping can't erase one.
Chat is live, as on qbreader: what someone types shows in the others'
feeds as they type it (`chat_typing`, sent at most every 100 ms, relayed
and never stored), and the sent message takes that line's place; closing
the box without sending, or the tab going away, removes it.

**Why.** Every Next and every verdict went player -> relay -> host tab ->
relay -> everyone; closing or refreshing the host tab ended the room; and
the host tab's timers (answer time-out, end of reading) are what Chrome
throttles in hidden tabs. Measured in three real browsers with 40 ms each
way, timed on a third player's screen (`../qbtd-soak/rooms_ab_1203.mjs`, 8 rounds each):

| | host tab (old) | room server (new) |
|---|---|---|
| Next -> first word | 386 ms | 151 ms |
| answer -> verdict | 172 ms | 85 ms |
| words shown past a buzz | 5 of 8 rounds | 0 of 8 |

Next also starts reading with the first word showing (qbreader does; the
clock's t0 is one step earlier — `Game.clockFor`), which is ~150 ms of the
Next gain; the rest is the two hops through the host.

**What stays in the reader.** Question picking: whoever presses Next sends
up to five picks from their own queue, which follows the room's shared
settings, and the room plays the first not played lately and announces the
next one; a scope change drops the announced one and players propose a new
one (`{t:'up'}`). Question text: each reader loads it and reports what the
server needs (unit count, note-run units, power mark, answerline — `meta`),
for the announced next question as soon as it's prefetched, so Next starts
reading at once (players-ready gate, 1.2 s cap).

**No writes, no timers.** The room's state (game, scores, the feed's last
80 lines, capped at 12 KB) rides on every socket's attachment — not billed,
survives hibernation (tested: the DO forgets its memory mid-game and picks
up from the sockets). It's gone when the last player leaves. Deadlines run
on the server's clock but nothing there wakes it: every client sends
`{t:'tick'}` when the next deadline passes on its synced clock (and again
every 400 ms while nothing changes), and the server checks its own clock.
A pending setTimeout would keep the DO awake (billed duration) for the
whole question; the only timer left is the buzz window (<= 200 ms).
Reconnects: a tab's id (`cid`) replaces its old socket and keeps its name.

**Cost on the Free plan** (account-wide, 100k DO requests + 13,000 GB-s a
day): one request per connection plus incoming messages at 1/20 (buzzes,
typing at <= ~7/s while answering, chat, ticks); no storage rows.

Tests: `tests/reader_rooms/` runs real reader clients against the real
`ReaderRoom` class in a fake DO context with no storage (a write would
throw).
