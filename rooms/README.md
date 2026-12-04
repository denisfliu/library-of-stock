# Reader rooms server

The multiplayer rooms behind `reader.html?room=<name>`: a Cloudflare Worker
with one Durable Object per room name (`ReaderRoom`). The room runs the game
(reading clock, buzz arbitration, the answer checker, scores, the room
feed); readers render its state. Design, protocol and measurements:
`docs/rooms.md` and the header of `worker.mjs`.

- `worker.mjs` — the Worker (routes `/rooms/<name>/ws` to that room's DO) and
  the `ReaderRoom` Durable Object: sockets, attachments, buzz window.
- `game.mjs` — the game itself, a pure state machine (no Cloudflare APIs),
  imported by the DO and by `tests/reader_rooms/`.
- Shared with the browser: `lib/js/reader_room.js` (clock, unitAt, scoring),
  `lib/js/answer_checker.js`, `lib/js/reveal_units.js`.

## Cost model

A room writes no storage: its state rides on the sockets' attachments (not
billed) and vanishes with its last player. It keeps no timers either —
players nudge it at each deadline (`{t:'tick'}`) — so it sleeps between
messages. What it costs is Durable Object requests: one per connection plus
incoming messages at 1/20 each (buzzes, typing, chat as it's typed, ticks), and a few
GB-s of duration. Free plan: 100k requests and 13,000 GB-s a day,
account-wide.

## Deploy

```bash
cd rooms
npx wrangler deploy          # creates los-rooms.<account>.workers.dev
```

`lib/js/reader_room.js` `DEFAULT_SERVER` must point at the deployed Worker.
Deploy the Worker before the site, so the reader never talks to a server
that doesn't exist yet. A self-hosted or local server can be tried with
`reader.html?server=<url>`.

## Local run

```bash
cd rooms && npx wrangler dev --port 8811         # the room server
python3 -m http.server 8798                      # the site, from the repo root
# open http://127.0.0.1:8798/reader.html?server=http://localhost:8811&room=study-hall
```

Tests: `node tests/reader_rooms/run_tests.js` (real readers against the real
DO class, with a fake DO context that has no storage at all).
