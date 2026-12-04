// reader_room.js — multiplayer rooms for the reader (reader.html).
//
// Transport + the pure pieces of room play, shared by the browser and the
// room server; the game glue lives in reader.js ("multiplayer rooms"
// block). Rooms run on rooms/worker.mjs (the los-rooms Worker, one Durable
// Object per named room), which runs the game itself: clock, buzzes,
// answer checking, scores, the room feed. Clients render its state:
//
//   - the reveal is a deterministic function of server time: a reading
//     state carries {t0, u0, wpm} (unit u0 became visible at server time
//     t0) and each client derives the visible unit from its own
//     clock-synced serverNow() via unitAt(). Nothing streams per word.
//   - the server imports unitAt/msUntilUnit/clampBuzz/buzzPoints/tally
//     from this file, so both sides count units and points the same way.
//
// Classic script (no modules — reader.js is a classic IIFE); exposes
// globalThis.qbReaderRoom and module.exports (the server and the node
// tests import it).
(function (root) {
'use strict';

const DEFAULT_SERVER = 'https://los-rooms.denisliu10.workers.dev';
// Room names are the URL: lowercase letters, digits and inner dashes.
const ROOM_RE = /^[a-z0-9](?:[a-z0-9-]{0,30}[a-z0-9])?$/;

/* ---------- reveal clock ----------
   Mirrors reader.js scheduleStep exactly: advancing from unit i to i+1
   takes msPerWord, times SLOW_FACTOR when either i or i+1 sits in a slow
   (score-clue note-run) span. unitAt(elapsed) is the number of visible
   units after `elapsed` ms of reading that began with u0 visible. */
function stepMs(i, slow, msPerWord, slowFactor) {
  return msPerWord * ((slow.has(i) || slow.has(i + 1)) ? slowFactor : 1);
}
function unitAt(elapsed, u0, nUnits, slow, msPerWord, slowFactor) {
  let u = u0, t = 0;
  if (elapsed <= 0) return Math.min(u0, nUnits);
  while (u < nUnits) {
    const d = stepMs(u, slow, msPerWord, slowFactor);
    if (t + d > elapsed) break;
    t += d; u++;
  }
  return u;
}
// ms after t0 at which unit index `u` becomes visible (inverse of unitAt).
function msUntilUnit(u, u0, slow, msPerWord, slowFactor) {
  let t = 0;
  for (let i = u0; i < u; i++) t += stepMs(i, slow, msPerWord, slowFactor);
  return t;
}

/* ---------- buzz position ----------
   A buzz carries the unit index the buzzer SAW (their own clock). The host
   trusts it within a window behind its own frozen position — enough for
   arbitration delay + one-way latency — and never ahead of it, so a
   tampered client can't claim a power it didn't earn by more than the
   slack. Claims outside the window fall back to the host's own index. */
const CLAIM_SLACK_MS = 700;
function clampBuzz(claimed, hostU, msPerWord) {
  if (!Number.isInteger(claimed)) return hostU;
  const slack = Math.ceil(CLAIM_SLACK_MS / Math.max(1, msPerWord)) + 1;
  if (claimed > hostU || claimed < hostU - slack) return hostU;
  return claimed;
}

/* ---------- scoring ----------
   The qb-scorekeeper rule table (SPEC.md): correct before the power mark
   15, else 10; wrong while the question is still being read -5, wrong
   after it finished 0. powerIdx = unit index of '(*)', -1 when unpowered.
   Power matches reader.js poweredBuzz: buzzing AT the mark counts. */
function buzzPoints(correct, u, powerIdx, nUnits) {
  if (correct) return (powerIdx >= 0 && u <= powerIdx) ? 15 : 10;
  return u < nUnits ? -5 : 0;
}
// Room totals from the finished-question log ([{buzzes:[{name,res,pts}]}],
// voided questions excluded by the caller) plus the live question's buzzes.
// z = 0s: wrong after the question had finished (no penalty).
function tally(questions) {
  const s = {};
  const row = n => (s[n] || (s[n] = { pts: 0, p: 0, g: 0, n: 0, z: 0 }));
  for (const q of questions) for (const b of q.buzzes || []) {
    if (b.res == null) continue;
    const r = row(b.name);
    r.pts += b.pts || 0;
    if (b.res === 'C') { if (b.pts >= 15) r.p++; else r.g++; }
    else if ((b.pts || 0) < 0) r.n++;
    else r.z++;
  }
  return s;
}

/* ---------- server clock ----------
   NTP-style offset from {t:'sync', c} -> {t:'sync', c, s} echoes; keep the
   lowest-RTT sample of the burst (least queueing noise). */
function makeClock() {
  let best = null;   // {rtt, offset}
  return {
    sample(c, s, now) {
      const rtt = now - c;
      if (rtt < 0) return;
      const offset = s - (c + rtt / 2);
      if (!best || rtt <= best.rtt) best = { rtt, offset };
    },
    now(local) { return (local == null ? Date.now() : local) + (best ? best.offset : 0); },
    rtt() { return best ? best.rtt : null; },
    synced() { return !!best; },
  };
}

/* ---------- transport ---------- */
// "Study Hall!" -> "study-hall"; null when nothing usable is left.
function normRoom(s) {
  const r = String(s || '').trim().toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 32)
    .replace(/-+$/, '');
  return ROOM_RE.test(r) ? r : null;
}
// A name for a new room: two short words.
const W1 = ['amber', 'brisk', 'calm', 'clever', 'cobalt', 'coral', 'crisp', 'dapper', 'eager', 'fern', 'golden',
  'hazel', 'ivory', 'jade', 'keen', 'lively', 'lunar', 'mellow', 'misty', 'nimble', 'olive', 'plucky', 'quiet',
  'rapid', 'rustic', 'sage', 'scarlet', 'silver', 'sunny', 'swift', 'teal', 'velvet', 'witty', 'zesty'];
const W2 = ['otter', 'heron', 'falcon', 'badger', 'lynx', 'marten', 'osprey', 'panda', 'quokka', 'raven', 'sparrow',
  'tapir', 'walrus', 'yak', 'zebra', 'beacon', 'canyon', 'delta', 'ember', 'fjord', 'grove', 'harbor', 'island',
  'meadow', 'orchard', 'prairie', 'quarry', 'ridge', 'summit', 'tundra', 'valley', 'willow', 'atlas', 'comet'];
function randomRoom(rand) {
  const r = rand || Math.random;
  return W1[Math.floor(r() * W1.length)] + '-' + W2[Math.floor(r() * W2.length)];
}

// One auto-reconnecting socket. It answers the server's RTT pings
// (latency-equalized buzzing needs them) and runs a short clock-sync burst
// on open. handlers: {onMessage(m), onOpen(), onClose()}.
function connect(opts) {
  const server = opts.server || DEFAULT_SERVER;
  const clock = opts.clock;
  let ws = null, closed = false, retry = null;
  const url = () => server.replace(/^http/, 'ws') + '/rooms/' + opts.room + '/ws?name='
    + encodeURIComponent(opts.name) + (opts.cid ? '&cid=' + encodeURIComponent(opts.cid) : '');
  function send(obj) {
    if (ws && ws.readyState === 1) { ws.send(JSON.stringify(obj)); return true; }
    return false;
  }
  function open() {
    ws = new WebSocket(url());
    ws.onopen = () => {
      if (clock) for (let i = 0; i < 5; i++) setTimeout(() => send({ t: 'sync', c: Date.now() }), i * 120);
      if (opts.onOpen) opts.onOpen();
    };
    ws.onmessage = e => {
      let m;
      try { m = JSON.parse(e.data); } catch (err) { return; }
      if (m.t === 'ping') { send({ t: 'pong', n: m.n, ts: m.ts }); return; }
      if (m.t === 'sync') { if (clock && typeof m.s === 'number') clock.sample(m.c, m.s, Date.now()); return; }
      if (m.t === 'full') closed = true;   // the room is full: don't keep knocking
      if (opts.onMessage) opts.onMessage(m);
    };
    ws.onclose = () => {
      if (opts.onClose) opts.onClose(closed);
      if (!closed) retry = setTimeout(open, 2000);
    };
  }
  open();
  return {
    send,
    close() { closed = true; if (retry) clearTimeout(retry); try { ws.close(); } catch (e) {} },
    open() { return !!ws && ws.readyState === 1; },
  };
}

// Shareable link for a room (the reader page itself with ?room=).
function joinUrl(room, server, href) {
  const u = new URL(href || location.href);
  u.search = ''; u.hash = '';
  u.searchParams.set('room', room);
  if (server && server !== DEFAULT_SERVER) u.searchParams.set('server', server);
  return u.toString();
}

const api = { DEFAULT_SERVER, unitAt, msUntilUnit, clampBuzz, CLAIM_SLACK_MS, buzzPoints, tally,
  makeClock, normRoom, randomRoom, connect, joinUrl };
root.qbReaderRoom = api;
if (typeof module !== 'undefined' && module.exports) module.exports = api;
})(typeof globalThis !== 'undefined' ? globalThis : this);
