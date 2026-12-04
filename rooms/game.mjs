// rooms/game.mjs — the room game: a pure state machine (no Cloudflare
// APIs), run by the ReaderRoom Durable Object in worker.mjs and driven
// directly by tests/reader_rooms. Every input takes `now` (the DO's clock)
// and the connected players; the snapshot it hands clients has the field
// names reader.js's room view reads. (Kept out of worker.mjs: a Worker's
// main module may export only handlers and classes.)

import RR from '../lib/js/reader_room.js';
import AC from '../lib/js/answer_checker.js';
import '../lib/js/reveal_units.js';

const SLOW_FACTOR = globalThis.qbRevealUnits.SLOW_FACTOR;
const checkAnswer = AC.checkAnswer;

export const ROOM_RE = /^[a-z0-9](?:[a-z0-9-]{0,30}[a-z0-9])?$/;
/* ---------- rules and limits ---------- */
export const ANSWER_MS = 10000;   // to answer after a buzz
export const PROMPT_MS = 10000;   // a prompt starts a fresh answer timer (qbreader)
export const GRACE_MS = 5000;     // buzz window after the reading ends
export const LOAD_CAP_MS = 1200;  // a loading question starts by then even if someone's slow
export const START_MAX_MS = 300;         // reading starts at most this far ahead
export const JITTER_MS = 60;             // on top of the slowest player's one-way latency
export const MAX_WINDOW_MS = 200;        // buzz collection window cap
export const MAX_COMP_MS = 100;          // buzz backdating cap (= RTT/2 cap)
export const RTT_SAMPLES = 8;
export const MAX_PLAYERS = 40;
export const NAME_MAX = 24;
const FEED_MAX = 80;
const RECENT_MAX = 60;
const STATE_BYTES = 12000;        // room state kept on each socket's attachment (cap 16 KB)
export const MSG_BYTES = 16384;

// Shared settings: the reader.js prefsObject keys a room shares.
export const CFG_KEYS = ['wpm', 'sent', 'dist', 'distSub', 'useDist', 'exactDist', 'voice', 'vrate',
  'cats', 'subsOff', 'altsOff', 'diffs', 'sections', 'set'];

function cleanCfg(c) {
  if (!c || typeof c !== 'object') return null;
  const p = {};
  for (const k of CFG_KEYS) if (k in c) p[k] = c[k];
  for (const k of ['cats', 'subsOff', 'altsOff', 'diffs', 'sections']) if (!Array.isArray(p[k])) p[k] = [];
  if (!p.set || typeof p.set !== 'object') p.set = null;
  p.wpm = typeof p.wpm === 'number' ? Math.max(120, Math.min(700, Math.round(p.wpm))) : 380;
  p.sent = typeof p.sent === 'number' ? Math.max(0, Math.min(99, Math.floor(p.sent))) : 0;
  p.vrate = typeof p.vrate === 'number' ? Math.max(0.6, Math.min(1.6, p.vrate)) : 1;
  p.voice = !!p.voice;
  return JSON.stringify(p).length <= 8192 ? p : null;
}

export function cleanMeta(m) {
  if (!m || typeof m !== 'object') return null;
  const n = m.n;
  if (!Number.isInteger(n) || n < 1 || n > 5000) return null;
  const slow = Array.isArray(m.slow) ? m.slow.filter(i => Number.isInteger(i) && i >= 0 && i < n).slice(0, 2000) : [];
  return {
    n, slow,
    pw: Number.isInteger(m.pw) && m.pw >= -1 && m.pw < n ? m.pw : -1,
    a: String(m.a || '').slice(0, 2000),
    ans: String(m.ans || '').slice(0, 200),
  };
}

export const cleanName = s => String(s || '').replace(/\s+/g, ' ').trim().slice(0, NAME_MAX) || 'Player';

/* ---------- the game ----------
   Pure state machine, no Cloudflare APIs: every input takes `now` (the
   DO's clock) and the list of connected players. Returns true when the
   state changed (the DO then broadcasts and persists it). The snapshot
   it hands clients has the field names reader.js's room view reads. */
export class Game {
  constructor(saved) {
    const g = saved || {};
    this.epoch = g.epoch || Math.random().toString(36).slice(2, 10);
    this.seq = g.seq || 0;
    this.qn = g.qn || 0;
    this.q = g.q || null;               // {id, voice}
    this.queued = g.queued || null;     // {id, voice}: the next question, announced for prefetch
    this.pre = g.pre || null;           // {id, sent, meta, names[]}: who has `queued` loaded
    this.recent = g.recent || [];
    this.phase = g.phase || 'idle';
    this.ended = !!g.ended;
    this.cfg = g.cfg || null;
    this.qcfg = g.qcfg || { sent: 0, wpm: 380, voice: false, vrate: 1 };   // fixed per question
    this.meta = g.meta || null;
    this.loadAt = g.loadAt || null;
    this.ready = g.ready || [];
    this.t0 = g.t0 ?? null; this.u0 = g.u0 || 0;
    this.pausedAt = g.pausedAt ?? null;
    this.graceEnd = g.graceEnd ?? null;
    this.answerStart = g.answerStart ?? null; this.answerEnd = g.answerEnd ?? null;
    this.buzzer = g.buzzer || null; this.buzzU = g.buzzU ?? null;
    this.prompt = g.prompt || null;
    this.locked = g.locked || [];
    this.buzzes = g.buzzes || [];
    this.voided = !!g.voided;
    this.typing = g.typing || '';       // the buzzer's latest typed text (judged on time-out)
    this.totals = g.totals || {};       // finished questions' tally
    this.nq = g.nq || 0;
    this.carded = g.carded ?? true;     // the finished question's card is in the feed
    this.feed = g.feed || [];
    this.fseq = g.fseq || 0;
    this.liveItem = g.liveItem ?? null; // feed item of the buzz being answered
    this.pending = false;               // buzz window open (in memory: it lasts <= 200 ms)
    this.pendingU = null;
    this.slowSet = null;
  }

  serialize() {
    const keys = ['epoch', 'seq', 'qn', 'q', 'queued', 'pre', 'recent', 'phase', 'ended', 'cfg', 'qcfg', 'meta',
      'loadAt', 'ready', 't0', 'u0', 'pausedAt', 'graceEnd', 'answerStart', 'answerEnd', 'buzzer', 'buzzU',
      'prompt', 'locked', 'buzzes', 'voided', 'typing', 'totals', 'nq', 'carded', 'feed', 'fseq', 'liveItem'];
    const o = {};
    for (const k of keys) o[k] = this[k];
    let s = JSON.stringify(o);
    // Fit the attachment: drop the oldest feed lines (then the pre-report's
    // slow list) until it does.
    while (s.length > STATE_BYTES && o.feed.length > 10) { o.feed = o.feed.slice(Math.ceil(o.feed.length / 4)); s = JSON.stringify(o); }
    if (s.length > STATE_BYTES && o.pre) { o.pre = null; s = JSON.stringify(o); }
    return s;
  }

  /* --- feed --- */
  log(item) {
    item.i = ++this.fseq;
    this.feed.push(item);
    if (this.feed.length > FEED_MAX) this.feed.splice(0, this.feed.length - FEED_MAX);
    return item.i;
  }
  item(i) { return this.feed.find(x => x.i === i) || null; }

  /* --- clock helpers --- */
  mpw() { return 60000 / this.qcfg.wpm; }
  slow() {
    if (!this.slowSet || this.slowSet.qn !== this.qn) { this.slowSet = new Set(this.meta ? this.meta.slow : []); this.slowSet.qn = this.qn; }
    return this.slowSet;
  }
  // Units visible on the room clock (text reading; read-aloud has no
  // server-side position).
  unitNow(now) {
    if (!this.meta || this.t0 == null) return 0;
    return RR.unitAt(now - this.t0, this.u0, this.meta.n, this.slow(), this.mpw(), SLOW_FACTOR);
  }
  readEnd() {
    if (!this.meta || this.t0 == null || this.qcfg.voice) return null;
    return this.t0 + RR.msUntilUnit(this.meta.n, this.u0, this.slow(), this.mpw(), SLOW_FACTOR);
  }

  /* --- membership --- */
  join(name) { this.log({ k: 'join', name }); return true; }
  leave(name, players) {
    this.log({ k: 'leave', name });
    this.ready = this.ready.filter(n => n !== name);
    if (this.pre) this.pre.names = this.pre.names.filter(n => n !== name);
    return true;
  }

  /* --- deadlines: run on every message and on {t:'tick'} --- */
  advance(now, players, lead) {
    let changed = false;
    if (this.phase === 'loading') {
      if (this.meta && (now >= this.loadAt + LOAD_CAP_MS || players.every(n => this.ready.includes(n)))) {
        this.start(now, lead); changed = true;
      }
    }
    if (this.phase === 'reading' && !this.pending) {
      if (this.graceEnd == null) {
        const re = this.readEnd();
        if (re != null && now >= re) { this.graceEnd = re + GRACE_MS; changed = true; }
      }
      if (this.graceEnd != null && now >= this.graceEnd) { this.end(now); changed = true; }
    }
    if (this.phase === 'buzzed' && this.answerEnd != null && now >= this.answerEnd) {
      this.judge(this.buzzer, this.typing, now, players, lead); changed = true;
    }
    return changed;
  }

  /* --- question flow --- */
  next(name, picks, now, players, lead) {
    if (!(this.phase === 'idle' || this.phase === 'done')) return false;
    this.cardIt();
    const seen = new Set(this.recent);
    if (this.q) seen.add(this.q.id);
    const ok = p => p && typeof p.id === 'string' && p.id.length <= 64 && !seen.has(p.id);
    const list = (Array.isArray(picks) ? picks : []).slice(0, 8).filter(ok);
    let cur = ok(this.queued) ? this.queued : null;
    if (!cur) cur = list.shift() || null;
    else { const k = list.findIndex(p => p.id === cur.id); if (k >= 0) list.splice(k, 1); }
    if (name) this.log({ k: 'next', name });
    if (!cur) {
      this.q = null; this.queued = null; this.pre = null; this.phase = 'idle'; this.ended = true;
      return true;
    }
    const preHit = this.pre && this.pre.id === cur.id && this.cfg && this.pre.sent === this.cfg.sent ? this.pre : null;
    const up = list.find(p => p.id !== cur.id) || null;
    this.qn++;
    this.q = { id: cur.id, voice: !!cur.voice && !!(this.cfg && this.cfg.voice) };
    this.queued = up ? { id: up.id, voice: !!up.voice } : null;
    this.pre = null;
    const c = this.cfg || {};
    this.qcfg = { sent: c.sent || 0, wpm: c.wpm || 380, voice: this.q.voice, vrate: c.vrate || 1 };
    this.meta = preHit ? preHit.meta : null;
    this.ready = preHit ? preHit.names.slice() : [];
    this.phase = 'loading'; this.ended = false; this.loadAt = now;
    this.t0 = null; this.u0 = 0; this.pausedAt = null; this.graceEnd = null;
    this.answerStart = null; this.answerEnd = null; this.buzzer = null; this.buzzU = null;
    this.prompt = null; this.locked = []; this.buzzes = []; this.voided = false; this.typing = '';
    this.carded = false; this.liveItem = null; this.pending = false; this.pendingU = null;
    this.advance(now, players, lead);   // everyone had it preloaded: start reading now
    return true;
  }
  start(now, lead) {
    this.phase = 'reading';
    this.u0 = 0;
    this.t0 = this.clockFor(now + lead);
  }
  // The clock for a reading that shows its next word at `at` (qbreader
  // shows the first word the moment reading starts): t0 is one step
  // earlier, since unit u0 + 1 becomes visible a step after t0. `at` is
  // past every player's arrival (lead), so nobody sees a word early. Read-
  // aloud keeps t0 = at: clients start the audio at t0.
  clockFor(at) {
    if (this.qcfg.voice || !this.meta || this.u0 >= this.meta.n) return at;
    return at - RR.msUntilUnit(this.u0 + 1, this.u0, this.slow(), this.mpw(), SLOW_FACTOR);
  }
  // The finished question goes into the feed as a card when the next one
  // starts (qbreader's END_CURRENT_TOSSUP), so the done screen keeps it.
  cardIt() {
    if (this.carded || !this.q) return;
    this.carded = true;
    this.log({ k: 'card', qn: this.qn, id: this.q.id, sent: this.qcfg.sent, ans: this.meta ? this.meta.ans : '', voided: this.voided,
      buzzes: this.buzzes.map(b => ({ name: b.name, u: b.u, res: b.res, pts: b.pts, said: b.said })) });
  }
  skip(name, picks, now, players, lead) {
    if (!this.q || !['loading', 'reading', 'paused'].includes(this.phase) || this.pending) return false;
    this.voided = true;
    this.end(now);
    return this.next(name, picks, now, players, lead);
  }
  end(now) {
    this.phase = 'done'; this.buzzer = null; this.prompt = null; this.answerEnd = null;
    this.pending = false; this.pendingU = null;
    if (this.q) {
      this.recent.push(this.q.id);
      if (this.recent.length > RECENT_MAX) this.recent.splice(0, this.recent.length - RECENT_MAX);
    }
    // A skipped question doesn't count as played, but a neg made before
    // the skip stands (as on qbreader), so skipping can't erase one.
    if (!this.voided) this.nq++;
    {
      const t = RR.tally([{ buzzes: this.buzzes }]);
      for (const [n, r] of Object.entries(t)) {
        const a = this.totals[n] || (this.totals[n] = { pts: 0, p: 0, g: 0, n: 0, z: 0 });
        for (const k of ['pts', 'p', 'g', 'n', 'z']) a[k] += r[k];
      }
    }
  }
  pause(name, u, now, lead) {
    if (this.phase === 'reading' && !this.pending) {
      this.pausedAt = this.qcfg.voice ? Math.max(0, Math.min(this.meta ? this.meta.n : 0, u | 0)) : this.unitNow(now);
      this.phase = 'paused';
      this.log({ k: 'pause', name });
      return true;
    }
    if (this.phase === 'paused') {
      this.resume(now, lead);
      this.log({ k: 'resume', name });
      return true;
    }
    return false;
  }
  resume(now, lead) {
    this.phase = 'reading';
    this.u0 = this.pausedAt != null ? this.pausedAt : 0;
    this.t0 = this.clockFor(now + lead);
    this.graceEnd = null; this.buzzer = null; this.prompt = null; this.answerEnd = null;
    this.pending = false; this.pendingU = null; this.liveItem = null;
  }
  // A client has the upcoming (or the loading) question: its meta, and that
  // it can start at once.
  preloaded(name, id, sent, meta, now, players, lead) {
    const m = cleanMeta(meta);
    if (this.phase === 'loading' && this.q && id === this.q.id && sent === this.qcfg.sent) {
      return this.loaded(name, this.qn, m, now, players, lead);
    }
    if (!this.queued || id !== this.queued.id || !m) return false;
    if (!this.pre || this.pre.id !== id || this.pre.sent !== sent) this.pre = { id, sent, meta: m, names: [] };
    if (!this.pre.names.includes(name)) this.pre.names.push(name);
    return false;   // nothing visible changed
  }
  loaded(name, qn, meta, now, players, lead) {
    if (this.phase !== 'loading' || qn !== this.qn) return false;
    if (!this.meta && meta) this.meta = meta;
    if (!this.ready.includes(name)) this.ready.push(name);
    return this.advance(now, players, lead);
  }
  ended_(now) {   // read-aloud finished on a client
    if (this.phase !== 'reading' || !this.qcfg.voice || this.graceEnd != null || this.t0 == null || now < this.t0 || this.pending) return false;
    this.graceEnd = now + GRACE_MS;
    return true;
  }

  /* --- buzzing --- */
  canBuzz(name) { return this.phase === 'reading' && !this.pending && !this.locked.includes(name) && this.t0 != null; }
  buzzPending(now) { this.pending = true; this.pendingU = this.unitNow(now); }
  buzzCancel() { this.pending = false; this.pendingU = null; }
  buzzWin(name, claimed, now) {
    if (this.phase !== 'reading') { this.buzzCancel(); return false; }
    const n = this.meta ? this.meta.n : 0;
    const hu = this.pendingU != null ? this.pendingU : this.unitNow(now);
    this.pending = false; this.pendingU = null;
    // Text: the buzzer's own position, within a window behind the room
    // clock. Read-aloud: no server position, so the claim within the text.
    this.buzzU = this.qcfg.voice ? (Number.isInteger(claimed) ? Math.max(0, Math.min(n, claimed)) : 0)
      : RR.clampBuzz(claimed, hu, this.mpw());
    // After the reading ended the buzz is at the end (a wrong answer costs 0).
    if (this.graceEnd != null) this.buzzU = n;
    this.phase = 'buzzed'; this.buzzer = name; this.prompt = null; this.typing = '';
    this.pausedAt = this.buzzU;
    this.answerStart = now; this.answerEnd = now + ANSWER_MS;
    this.log({ k: 'buzzed', name });
    this.liveItem = this.log({ k: 'buzz', name, said: '', res: null });
    return true;
  }
  setTyping(name, text) {
    if (this.phase !== 'buzzed' || name !== this.buzzer) return false;
    this.typing = String(text || '').slice(0, 300);
    return false;   // relayed, not a state change
  }
  answer(name, text, now, players, lead) {
    if (this.phase !== 'buzzed' || name !== this.buzzer) return false;
    return this.judge(name, String(text || '').slice(0, 300), now, players, lead);
  }
  judge(name, raw, now, players, lead) {
    raw = String(raw || '').trim();
    const a = this.meta ? this.meta.a : '';
    const { directive, directedPrompt } = checkAnswer(a, raw);
    const live = this.item(this.liveItem);
    if (directive === 'prompt' && raw) {
      this.prompt = { text: directedPrompt || '', said: raw.slice(0, 120), n: (this.prompt ? this.prompt.n : 0) + 1 };
      this.answerStart = now; this.answerEnd = now + PROMPT_MS; this.typing = '';
      if (live) { live.said = raw.slice(0, 120); live.prompt = directedPrompt || ''; }
      this.log({ k: 'prompt', name, text: directedPrompt || '' });
      this.liveItem = this.log({ k: 'buzz', name, said: '', res: null });
      return true;
    }
    const ok = directive === 'accept';
    const n = this.meta ? this.meta.n : 0, pw = this.meta ? this.meta.pw : -1;
    const pts = RR.buzzPoints(ok, this.buzzU, pw, n);
    this.buzzes.push({ name, u: this.buzzU, res: ok ? 'C' : 'W', pts, said: raw.slice(0, 120) });
    if (live) { live.said = raw.slice(0, 120); live.res = ok ? 'C' : 'W'; live.pts = pts; }
    this.log({ k: 'verdict', name, res: ok ? 'C' : 'W', pts });
    this.liveItem = null; this.buzzer = null; this.prompt = null; this.answerEnd = null; this.typing = '';
    if (ok) { this.end(now); return true; }
    this.locked.push(name);
    if (!players.some(p => !this.locked.includes(p))) { this.end(now); return true; }
    this.resume(now, lead);
    return true;
  }
  override(name, res) {
    if (this.phase !== 'done' || this.voided || !(res === 'C' || res === 'W')) return false;
    const b = this.buzzes[this.buzzes.length - 1];
    if (!b || b.res === res) return false;
    const before = RR.tally([{ buzzes: [b] }])[b.name];
    b.res = res;
    b.pts = RR.buzzPoints(res === 'C', b.u, this.meta ? this.meta.pw : -1, this.meta ? this.meta.n : 0);
    const after = RR.tally([{ buzzes: [b] }])[b.name];
    const a = this.totals[b.name] || (this.totals[b.name] = { pts: 0, p: 0, g: 0, n: 0, z: 0 });
    for (const k of ['pts', 'p', 'g', 'n', 'z']) a[k] += (after[k] || 0) - (before[k] || 0);
    // The buzz line keeps what the checker said; the override is its own line.
    this.log({ k: 'override', name, who: b.name, res, pts: b.pts });
    return true;
  }

  /* --- settings + chat --- */
  setCfg(name, cfg) {
    const c = cleanCfg(cfg);
    if (!c) return false;
    const before = this.cfg;
    if (before && JSON.stringify(before) === JSON.stringify(c)) return false;
    this.cfg = c;
    if (before) for (const ch of cfgChanges(before, c)) this.log(Object.assign({ k: 'cfg', name }, ch));
    // The announced next question was picked under the old scope: drop it
    // (players propose a new one, {t:'up'}). Speed changes keep it.
    const scope = ['cats', 'subsOff', 'altsOff', 'sections', 'diffs', 'set', 'dist', 'distSub', 'useDist', 'exactDist', 'voice'];
    if (before && this.queued && scope.some(k => JSON.stringify(before[k]) !== JSON.stringify(c[k]))) { this.queued = null; this.pre = null; }
    return true;
  }
  // No next question announced (the scope changed): take a player's picks.
  upcoming(picks) {
    if (this.queued || !this.q || this.ended) return false;
    const seen = new Set(this.recent); seen.add(this.q.id);
    const p = (Array.isArray(picks) ? picks : []).slice(0, 8)
      .find(x => x && typeof x.id === 'string' && x.id.length <= 64 && !seen.has(x.id));
    if (!p) return false;
    this.queued = { id: p.id, voice: !!p.voice };
    return true;
  }
  chat(name, text) {
    const t = String(text || '').trim().slice(0, 300);
    if (!t) return false;
    this.log({ k: 'chat', name, text: t });
    return true;
  }

  snapshot(players) {
    const live = this.phase === 'done' || !this.q || this.voided ? [] : [{ buzzes: this.buzzes }];
    const tot = JSON.parse(JSON.stringify(this.totals));
    for (const [n, r] of Object.entries(RR.tally(live))) {
      const a = tot[n] || (tot[n] = { pts: 0, p: 0, g: 0, n: 0, z: 0 });
      for (const k of ['pts', 'p', 'g', 'n', 'z']) a[k] += r[k];
    }
    return {
      v: 1, kind: 'reader', epoch: this.epoch, seq: ++this.seq, qn: this.qn,
      q: this.q, next: this.queued ? { id: this.queued.id } : null, phase: this.phase, ended: this.ended,
      t0: this.t0, u0: this.u0, a0: null, pausedAt: this.pausedAt, graceEnd: this.graceEnd,
      answerStart: this.answerStart, answerEnd: this.answerEnd, loadAt: this.loadAt,
      cfg: this.cfg, buzzer: this.buzzer, buzzU: this.buzzU, prompt: this.prompt,
      locked: this.locked.slice(), buzzes: this.buzzes.map(b => Object.assign({}, b)), voided: this.voided,
      sent: this.qcfg.sent, wpm: this.qcfg.wpm, voice: this.qcfg.voice, vrate: this.qcfg.vrate,
      readEnd: this.readEnd(), scores: tot, nq: this.nq, players, recent: this.recent.slice(-RECENT_MAX),
      feed: this.feed, live: this.liveItem,
    };
  }
}

// Feed lines for a settings change (reader.js words them).
function cfgChanges(a, b) {
  const out = [];
  const same = k => JSON.stringify(a[k]) === JSON.stringify(b[k]);
  if (!same('wpm')) out.push({ what: 'wpm', v: b.wpm });
  if (!same('diffs')) out.push({ what: 'diffs', v: b.diffs.slice().sort((x, y) => x - y) });
  if (!same('cats') || !same('subsOff') || !same('altsOff') || !same('sections')
      || !same('dist') || !same('distSub') || !same('useDist') || !same('exactDist')) out.push({ what: 'cats' });
  if (!same('set')) out.push({ what: 'set', v: b.set ? b.set.slug : null });
  if (!same('sent')) out.push({ what: 'sent', v: b.sent });
  if (!same('voice')) out.push({ what: 'voice', v: b.voice });
  else if (!same('vrate') && b.voice) out.push({ what: 'vrate', v: b.vrate });
  return out;
}

