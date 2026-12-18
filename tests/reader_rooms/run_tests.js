// Tests for reader multiplayer rooms: the room server (rooms/worker.mjs —
// the Durable Object and its game), the transport helpers
// (lib/js/reader_room.js) and the "multiplayer rooms" block of
// lib/js/reader.js.
//
// Part 1 checks the pure helpers: the reveal clock against reader.js's own
// scheduleStep timing, buzz clamping, the scoring table, the tally, the
// clock-offset estimate, room names.
//
// Part 2 plays whole games. Several REAL reader clients (the sliced room
// block + startQuestion + record, each in its own vm context with its own
// state and a different local clock skew) talk to the REAL room server
// class, driven through a fake Durable Object context: sockets with
// attachments and NO storage at all (any storage call would throw — the
// room server must not write). Time is virtual; messages carry per-client
// latency; the server's clock and its one timer are the virtual ones.
// Run: node tests/reader_rooms/run_tests.js
'use strict';
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const { checkAnswer } = require('../../lib/js/answer_checker.js');
const RRmod = require('../../lib/js/reader_room.js');

const ROOT = path.join(__dirname, '../..');
const readerSrc = fs.readFileSync(path.join(ROOT, 'lib/js/reader.js'), 'utf8');
const roomSrc = fs.readFileSync(path.join(ROOT, 'lib/js/reader_room.js'), 'utf8');
const unitsSrc = fs.readFileSync(path.join(ROOT, 'lib/js/reveal_units.js'), 'utf8');

function slice(startMarker, endMarker) {
  const i = readerSrc.indexOf(startMarker);
  const j = readerSrc.indexOf(endMarker, i);
  if (i < 0 || j < 0) throw new Error('marker not found: ' + startMarker);
  return readerSrc.slice(i, j);
}

let pass = 0, fail = 0;
function check(name, cond, extra) {
  if (cond) { pass++; console.log('  ok  ' + name); }
  else { fail++; console.log('FAIL  ' + name + (extra !== undefined ? '  ' + JSON.stringify(extra) : '')); }
}

/* ================= part 1: pure helpers ================= */
console.log('pure helpers');
{
  const ctx = vm.createContext({ globalThis: {} }); ctx.globalThis = ctx;
  vm.runInContext(unitsSrc, ctx);
  const { SLOW_FACTOR } = ctx.qbRevealUnits;
  const slow = new Set([3, 4, 5, 9]);
  const n = 14, mpw = 100;
  const edges = [0];
  let t = 0;
  for (let i = 0; i < n; i++) { t += mpw * ((slow.has(i) || slow.has(i + 1)) ? SLOW_FACTOR : 1); edges.push(t); }
  let ok = true;
  for (let ms = 0; ms <= t + 500; ms += 7) {
    let ref = 0; while (ref < n && edges[ref + 1] <= ms) ref++;
    if (RRmod.unitAt(ms, 0, n, slow, mpw, SLOW_FACTOR) !== ref) { ok = false; break; }
  }
  check('unitAt matches the scheduleStep timer chain (slow spans included)', ok);
  check('unitAt resumes from u0', RRmod.unitAt(0, 7, n, slow, mpw, SLOW_FACTOR) === 7
    && RRmod.unitAt(edges[8] - edges[7], 7, n, slow, mpw, SLOW_FACTOR) === 8);
  check('unitAt clamps at the end', RRmod.unitAt(1e9, 0, n, slow, mpw, SLOW_FACTOR) === n);
  check('unitAt before t0 shows u0', RRmod.unitAt(-50, 4, n, slow, mpw, SLOW_FACTOR) === 4);
  check('msUntilUnit inverts unitAt', [1, 5, 9, 14].every(u =>
    RRmod.unitAt(RRmod.msUntilUnit(u, 0, slow, mpw, SLOW_FACTOR), 0, n, slow, mpw, SLOW_FACTOR) === u));

  check('clampBuzz keeps an honest claim', RRmod.clampBuzz(18, 20, 100) === 18);
  check('clampBuzz rejects a claim ahead of the server', RRmod.clampBuzz(25, 20, 100) === 20);
  check('clampBuzz rejects a claim far behind the server', RRmod.clampBuzz(5, 20, 100) === 20);
  check('clampBuzz without a claim uses the server position', RRmod.clampBuzz(undefined, 20, 100) === 20);

  check('scoring: power / ten / neg / late miss', RRmod.buzzPoints(true, 4, 5, 10) === 15
    && RRmod.buzzPoints(true, 5, 5, 10) === 15 && RRmod.buzzPoints(true, 6, 5, 10) === 10
    && RRmod.buzzPoints(true, 2, -1, 10) === 10 && RRmod.buzzPoints(false, 9, 5, 10) === -5
    && RRmod.buzzPoints(false, 10, 5, 10) === 0);
  const tl = RRmod.tally([{ buzzes: [{ name: 'A', res: 'W', pts: -5 }, { name: 'B', res: 'C', pts: 15 }] },
    { buzzes: [{ name: 'A', res: 'C', pts: 10 }, { name: 'B', res: 'W', pts: 0 }] }]);
  check('tally sums points and P/G/N/0', tl.A.pts === 5 && tl.A.g === 1 && tl.A.n === 1 && tl.A.z === 0
    && tl.B.pts === 15 && tl.B.p === 1 && tl.B.n === 0 && tl.B.z === 1, tl);

  const clk = RRmod.makeClock();
  clk.sample(1000, 6050, 1100);
  clk.sample(2000, 7020, 2040);
  check('clock keeps the lowest-RTT sample', clk.now(10000) === 15000 && clk.rtt() === 40);
  check('room names: anything typed becomes a URL name', RRmod.normRoom(' Study Hall! ') === 'study-hall'
    && RRmod.normRoom('--a--') === 'a' && RRmod.normRoom('CPXA') === 'cpxa' && RRmod.normRoom('!!!') === null
    && RRmod.normRoom('x'.repeat(40)).length === 32);
  check('a random room name is a valid URL name', Array.from({ length: 50 }, () => RRmod.randomRoom())
    .every(r => RRmod.normRoom(r) === r));
  check('the room link carries the name', RRmod.joinUrl('study-hall', null, 'https://x.test/reader.html?a=1#h')
    === 'https://x.test/reader.html?room=study-hall');
}

/* ================= part 2: games against the real room server ================= */

// ---- virtual time ----
let NOW = 1_700_000_000_000;
let seqT = 0;
const timers = [];
function addTimer(fn, ms, interval) {
  const t = { at: NOW + Math.max(0, ms || 0), fn, ms: Math.max(1, ms || 0), interval, id: ++seqT, live: true };
  timers.push(t);
  return t;
}
function clearT(t) { if (t) t.live = false; }
const flush = () => new Promise(r => setImmediate(r));
async function advance(ms) {
  const end = NOW + ms;
  for (;;) {
    let next = null;
    for (const t of timers) if (t.live && t.at <= end && (!next || t.at < next.at || (t.at === next.at && t.id < next.id))) next = t;
    if (!next) break;
    NOW = next.at;
    if (next.interval) next.at += next.ms; else next.live = false;
    next.fn();
    await flush(); await flush();
  }
  NOW = end;
  for (let i = timers.length - 1; i >= 0; i--) if (!timers[i].live) timers.splice(i, 1);
  await flush();
}

// ---- the room server: the real ReaderRoom in a fake Durable Object ----
// ctx has getWebSockets/acceptWebSocket and nothing else: no storage, so a
// storage write anywhere in the server fails the run.
let ReaderRoom, GAME;
function makeServer() {
  const S = { conns: [], frames: 0 };
  const ctx = {
    getWebSockets: () => S.conns.filter(c => c.live).map(c => c.ws),
    acceptWebSocket() {},
  };
  S.room = new ReaderRoom(ctx, { NOW: () => NOW, LATER: (fn, ms) => { const t = addTimer(fn, ms); t.server = true; return t; } });
  S.connect = (name, cid, lat, onmsg, onopen) => {
    const c = { lat, live: false, open: true, att: null };
    c.ws = {
      send: m => { if (c.open) addTimer(() => { if (c.open) onmsg(JSON.parse(m)); }, lat); },
      serializeAttachment(a) {
        const s = JSON.stringify(a);
        if (s.length > 16384) throw new Error('attachment over 16 KB: ' + s.length);
        c.att = s;
      },
      deserializeAttachment() { return c.att ? JSON.parse(c.att) : null; },
      close() { c.open = false; if (c.live) { c.live = false; S.room.webSocketClose(c.ws); } },
    };
    addTimer(() => { c.live = true; S.conns.push(c); S.room.accept(c.ws, name, cid); onopen && onopen(); }, lat);
    c.send = m => addTimer(() => { if (c.live) { S.frames++; S.room.webSocketMessage(c.ws, JSON.stringify(m)); } }, lat);
    return c;
  };
  // the socket drops (network): the server hears the close
  S.drop = c => { c.open = false; if (c.live) { c.live = false; S.room.webSocketClose(c.ws); } };
  // the DO is evicted from memory while its sockets stay connected
  S.hibernate = () => { S.room.game = null; S.room.cands = null; };
  S.attBytes = () => Math.max(0, ...S.conns.filter(c => c.live).map(c => (c.att || '').length));
  return S;
}

// ---- question corpus ----
const ANS = 'Igor <b><u>Stravinsky</u></b> [accept Igor Fyodorovich Stravinsky; prompt on Igor]';
function mkDoc(i) {
  const lead = 'This composer wrote a ballet whose opening bassoon solo sits in a high register and whose '
    + 'premiere in Paris caused a riot in the year nineteen thirteen at the theatre';
  return {
    _id: 'q' + i,
    question_sanitized: lead + ' (*) where Nijinsky danced. For 10 points, name this Russian composer of The Rite of Spring.',
    answer: ANS, answer_sanitized: 'Igor Stravinsky [accept Igor Fyodorovich Stravinsky; prompt on Igor]',
    category: 'Fine Arts', subcategory: 'Auditory Fine Arts', alternate_subcategory: '',
    packet: { number: 1, name: '1' }, number: i + 1,
  };
}
const NQ = 16;
const DOCS = new Map(); for (let i = 0; i < NQ; i++) DOCS.set('q' + i, mkDoc(i));

// ---- one reader client ----
const roomBlock = slice('/* ---------- multiplayer rooms ----------', '/* ---------- boot ----------');
const clientCode = [
  `
let CAT = null, ID2ROW = null, ID2SLUG = new Map();
let queue = [], qpos = -1;
let room = null, cur = null, phase = 'idle';
let wordIdx = 0, tick = null, graceTimer = null, graceAnim = null, buzzAt = null;
let history = [], prevIdx = -1, histSeq = 0;
let LOG = [];
const sessionRows = [];
let HEARD_LOG = [];
const HEARD_MAX = 5000;
function saveHeard() {}
const sessionHeard = [];
const settings = { wpm: 600, sent: 0, scoreGiveaway: true, voice: false, drill: false, useDist: true, exactDist: false };
const filters = { cats: new Set(), subsOff: new Set(), altsOff: new Set(), sections: new Set(), diffs: new Set([7]) };
const setPick = { slug: null, from: null, to: null };
const listPick = { name: null, ids: [] };
let SET_IDX = null;
const window = { losReaderHook: {}, history: { replaceState() {} }, addEventListener() {} };
const location = { href: 'https://example.test/reader.html', search: '' };
let __saves = 0, __queues = 0;
const localStorage = { getItem: () => null, setItem() { __saves++; } };
const sessionStorage = { _m: {}, getItem(k) { return this._m[k] || null; }, setItem(k, v) { this._m[k] = v; } };
const PREFS = 'losReaderPrefsV1';
const DEFAULT_DIST = { 'Literature': 4, 'History': 4, 'Science': 4, 'Fine Arts': 3 };
let AUDIO_HAVE = null;
function loadAudioIndex() { return Promise.resolve(null); }
function enterAudioMode() {}
function syncControls() {}
function renderFilters() {}
function rebuildQueue() { __queues++; }
function onFilter() { savePrefs(); }
function __el(tag) {
  const el = {
    tag, className: '', innerHTML: '', dataset: {}, hidden: false, parent: null,
    replaceWith(n) { const p = this.parent; if (!p) return; const i = p.children.indexOf(this); p.children[i] = n; n.parent = p; this.parent = null; },
    remove() { const p = this.parent; if (!p) return; p.children.splice(p.children.indexOf(this), 1); this.parent = null; },
    querySelector() { return { outerHTML: '' }; },
  };
  return el;
}
const document = { body: { dataset: {} }, createElement: __el };
const navigator = {};
const audioEl = null;
const POPS = {};
const esc = s => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
const answerHTML = a => a;
const answerMain = a => String(a || '').replace(/\\s*[\\[(][\\s\\S]*$/, '').trim() || String(a || '');
const qdataErrorHtml = e => 'ERR ' + e;
const __els = new Map();
function $(id) {
  if (!__els.has(id)) __els.set(id, {
    id, classList: { _s: new Set(), add(c) { this._s.add(c); }, remove(c) { this._s.delete(c); },
      toggle(c, on) { (on === undefined ? !this._s.has(c) : on) ? this._s.add(c) : this._s.delete(c); },
      contains(c) { return this._s.has(c); } },
    style: {}, dataset: {}, value: '', textContent: '', innerHTML: '', className: '', hidden: false, disabled: false,
    focus() {}, select() {}, blur() {}, addEventListener() {},
    children: [], prepend(c) { this.children.unshift(c); c.parent = this; },
    after() {},
    appendChild(c) { this.children.push(c); c.parent = this; },
    get firstChild() { return this.children[0]; }, scrollHeight: 0, scrollTop: 0, clientHeight: 0,
  });
  return __els.get(id);
}
let __status = { cls: '', text: '' };
function setStatus(cls, text) { __status = { cls, text }; }
let __renders = 0;
function renderQText() { __renders++; }
function setProgress() {}
function clearTimers() {}
function stopAudio() {}
function pushHistory() { if (cur) history.push({ snap: cur, buzzAt, res: cur.res != null ? cur.res : null, hid: ++histSeq }); }
function qhistEl(h) { const el = __el('div'); el.className = 'qh'; el.id = 'qh-' + h.hid; el.dataset.hid = h.hid;
  el.innerHTML = 'card ' + (h.snap ? h.snap.q.id : h.lazy.id) + ' ' + (h.snap ? 'seen' : 'lazy'); return el; }
function qhistHeadHtml() { return ''; }
function togglePop() {}
function showWiki() {}
function scoreModeOn() { return settings.sent === 'score'; }
function syncMobileBar() {}
function syncSession() {}
function renderScoreboard() {}
function syncQPane() {}
function prefetchAudio() {}
function audioMode() { return false; }
function hasAudio() { return false; }
function voiceAvailable() { return false; }
function voiceRate() { return 1; }
function attachSidecar() { return Promise.resolve(null); }
function saveLog() {}
function queueSize() { return queue.length; }
function updateButtons() { if (room) roomButtons(); }
function catName() { return ''; } function subName() { return ''; } function altName() { return ''; }
function answerKey(a, as) { return (as || a || '').split('[')[0].trim().toLowerCase(); }
function shardFor() { return Promise.resolve(__DOCS); }
const { buildUnits, slowSpans, SLOW_FACTOR } = globalThis.qbRevealUnits;
`,
  slice('const ABBREV', 'const { buildUnits'),
  slice('/* ---------- reading plan', '\n/* ---------- answer checking'),
  slice('function wordUnitStarts', '\n// Reveal-unit index for'),
  slice('function startQuestion(', '\nfunction scheduleStep()'),
  slice('function renderVerdict', '\nfunction showJudge'),
  slice('function record(', '\n// --- stats state ---'),
  slice('function qhistResult(', '\nfunction qhistAdd('),
  slice('function pillLabels()', '\nfunction syncPills()'),
  slice('function prefsObject()', '\n// Sentences-read control'),
  roomBlock,
  `
globalThis.__api = {
  get room() { return room; }, get cur() { return cur; }, get phase() { return phase; },
  get wordIdx() { return wordIdx; }, get buzzAt() { return buzzAt; }, get LOG() { return LOG; },
  get HEARD() { return HEARD_LOG; }, get history() { return history; },
  get status() { return __status; }, get queue() { return queue; }, get qpos() { return qpos; },
  get saves() { return __saves; }, get queues() { return __queues; }, SLOW: SLOW_FACTOR,
  settings, filters, setPick, $, roomPillsChanged, savePrefs, roomNext, roomSkip, roomPause, roomChatSend, roomTyping,
  roomEnter, roomLeave, roomMain, qhistResult, roomChatTyping, roomChatClose, roomBuzz, roomSubmit, roomOverride, roomPicks,
  boot(cat, id2row, q) { CAT = cat; ID2ROW = id2row; queue = q; qpos = -1; },
};`,
].join('\n');

function makeCat() {
  const ids = [...DOCS.keys()];
  return {
    cat: {
      tossups: { id: ids, set: ids.map(() => 0), category: ids.map(() => 0), subcategory: ids.map(() => 0),
        alternate_subcategory: ids.map(() => -1), difficulty: ids.map(() => 7), section: ids.map(() => -1) },
      sets: [{ slug: '2026-test', name: '2026 Test Set', year: 2026 }],
      section_values: [],
    },
    id2row: new Map(ids.map((id, r) => [id, r])),
  };
}

// order: this client's queue (row indexes); defaults to every question in order
function makeClient(S, name, { skew = 0, lat = 20, roomName = 'test-room', order = null, cid = null } = {}) {
  const ctx = vm.createContext({
    console, Set, Map, Object, Array, JSON, Number, String, Math, Promise, Error, URL, URLSearchParams,
    Blob: function () {}, ArrayBuffer, DataView, Uint8Array,
    Date: { now: () => NOW + skew },
    setTimeout: (fn, ms) => addTimer(fn, ms, false), clearTimeout: clearT,
    setInterval: (fn, ms) => addTimer(fn, ms, true), clearInterval: clearT,
    confirm: () => true, globalThis: {},
  });
  ctx.globalThis = ctx;
  ctx.qbCheckAnswer = checkAnswer;
  ctx.__DOCS = DOCS;
  vm.runInContext(unitsSrc, ctx, { filename: 'reveal_units.js' });
  vm.runInContext(roomSrc, ctx, { filename: 'reader_room.js' });
  // Swap the WebSocket transport for the in-process server; everything
  // else in reader_room.js (clock, rules) is the real code.
  const api0 = {};
  ctx.qbReaderRoom.connect = opts => {
    let c = null, closed = false;
    const sock = {
      send(m) { if (c && c.live) { c.send(m); return true; } return false; },
      close() { closed = true; if (c) S.drop(c); },
      open() { return !!c && c.live; },
    };
    const dial = () => {
      c = S.connect(opts.name, opts.cid, lat, m => {
        if (closed) return;
        if (m.t === 'sync') { opts.clock.sample(m.c, m.s, ctx.Date.now()); return; }
        if (m.t === 'ping') { sock.send({ t: 'pong', n: m.n, ts: m.ts }); return; }
        if (m.t === 'full') closed = true;
        opts.onMessage && opts.onMessage(m);
      }, () => {
        for (let i = 0; i < 5; i++) addTimer(() => sock.send({ t: 'sync', c: ctx.Date.now() }), i * 120);
        opts.onOpen && opts.onOpen();
      });
    };
    dial();
    // the network drops this socket; it reconnects 2 s later (RR.connect's retry)
    api0.netDrop = () => { S.drop(c); addTimer(() => { if (!closed) dial(); }, 2000); };
    return sock;
  };
  vm.runInContext(clientCode, ctx, { filename: 'reader.js (rooms slice)' });
  const api = ctx.__api;
  const { cat, id2row } = makeCat();
  api.boot(cat, id2row, order || [...Array(NQ).keys()]);
  if (cid) ctx.sessionStorage.setItem('losReaderRoomCid', cid);
  api.roomEnter({ room: roomName, name });
  api.name = name;
  api.netDrop = () => api0.netDrop();
  return api;
}

const game = S => S.room.game;
// Wait until the server is reading (or ms past its t0).
async function afterStart(S, ms) {
  for (let i = 0; i < 1000 && !(game(S) && game(S).phase === 'reading' && game(S).t0 != null); i++) await advance(5);
  await advance(Math.max(0, game(S).t0 + ms - NOW));
}
const answer = (cl, text) => { cl.$('answerinput').value = text; cl.roomSubmit(); };
const n = cl => cl.cur.units.length;
const powerIdx = cl => cl.cur.units.findIndex(u => u.t === '(*)');
const logRow = (cl, qid) => cl.LOG.find(r => r.id === qid);
// The feed as plain text lines, top (newest) first.
const feedText = cl => cl.$('chatlog').children.map(el => String(el.innerHTML).replace(/<[^>]+>/g, '').replace(/\s+/g, ' ').trim());

(async function main() {
  ({ ReaderRoom } = await import('../../rooms/worker.mjs'));
  ({ Game: GAME } = await import('../../rooms/game.mjs'));

  /* ---- game 1 ---- */
  console.log('game: neg -> resume -> correct');
  let S = makeServer();
  const A = makeClient(S, 'Ann', { skew: 0, lat: 15 });
  const K = makeClient(S, 'Kim', { skew: 4321, lat: 40 });
  const M = makeClient(S, 'Sam', { skew: -2500, lat: 25 });
  await advance(1000);
  check('nobody hosts: everyone sees three players', [A, K, M].every(c => c.room.roster.size === 3), [A, K, M].map(c => c.room.roster.size));
  check('clocks synced despite skew', [K, M].every(c => Math.abs(c.room.clock.now() - NOW) < 30));
  check('a new room takes the first player\'s settings', game(S).cfg && game(S).cfg.wpm === 600);
  check('the feed shows who joined, newest on top', feedText(A).slice(0, 3).join(' | ') === 'Kim joined the game | Sam joined the game | You joined the game',
    feedText(A).slice(0, 3));

  K.roomMain();   // anyone can start
  await advance(200);
  check('everyone has question 1', [A, K, M].every(c => c.cur && c.cur.q.id === 'q0'));
  check('reading starts once every player has it', game(S).phase === 'reading');
  check('the server knows the question from the players\' report', game(S).meta && game(S).meta.n === n(A) && game(S).meta.pw === powerIdx(A));
  await afterStart(S, 250);
  check('reading on every screen', [A, K, M].every(c => c.phase === 'reading'));
  await advance(1000);
  const us = [A, K, M].map(c => c.wordIdx);
  check('reveal positions agree across clients (±1 unit)', Math.max(...us) - Math.min(...us) <= 1, us);
  check('reveal advanced about 12 units (1.25 s at 600 wpm)', us[0] >= 11 && us[0] <= 13, us);

  K.roomBuzz();
  const kimU = K.room.myBuzz.u;
  check('buzzer freezes immediately', !!K.room.myBuzz);
  let kimMax = K.wordIdx;
  const shown = [A, K, M].map(c => c.wordIdx), shrank = [];
  for (let t = 0; t < 300; t += 5) {
    await advance(5);
    kimMax = Math.max(kimMax, K.wordIdx);
    [A, K, M].forEach((c, i) => { if (c.wordIdx < shown[i]) shrank.push([c.name, shown[i], c.wordIdx]); shown[i] = c.wordIdx; });
  }
  check('the buzzer sees no word past their buzz', kimMax === kimU, [kimU, kimMax]);
  check('no screen takes back a word when the buzz lands', !shrank.length, shrank);
  check('server state: Kim buzzed', game(S).phase === 'buzzed' && game(S).buzzer === 'Kim');
  check('credited position is what Kim saw', game(S).buzzU === kimU, [game(S).buzzU, kimU]);
  check('the room pauses at Kim\'s buzz point', game(S).pausedAt === kimU);
  check('everyone frozen on Kim', [A, K, M].every(c => c.phase === 'buzzed') && M.status.text.includes('Kim'));
  check('the feed says Kim buzzed, with a live buzz line on top', feedText(M)[0].startsWith('Buzz Kim') && feedText(M)[1] === 'Kim buzzed',
    feedText(M).slice(0, 2));
  const frozen = M.wordIdx;
  await advance(500);
  check('reading stays frozen while Kim answers', M.wordIdx === frozen);
  check('only Kim gets the answer box', K.$('answerrow').classList.contains('show') && !M.$('answerrow').classList.contains('show'));
  M.roomBuzz();
  await advance(100);
  check('nobody else can buzz during an answer', game(S).buzzer === 'Kim' && !M.room.myBuzz);

  K.$('answerinput').value = 'Prok'; K.roomTyping();
  K.$('answerinput').value = 'Prokof'; K.roomTyping();
  await advance(150);
  check('others see the answer as it\'s typed', M.room.typing && M.room.typing.text === 'Prok' && feedText(M)[0] === 'Buzz Kim Prok',
    feedText(M)[0]);
  await advance(200);
  check('the trailing send lands the latest text', feedText(M)[0] === 'Buzz Kim Prokof', feedText(M)[0]);
  const tAns = NOW;
  answer(K, 'Prokofiev');
  let tVerdict = null;
  for (let i = 0; i < 300 && tVerdict == null; i++) { await advance(1); if (/Incorrect/.test(feedText(M)[1] || '')) tVerdict = NOW; }
  check('a verdict reaches the others in two hops (Kim 40 ms + Sam 25 ms)', tVerdict != null && tVerdict - tAns <= 70, tVerdict - tAns);
  await advance(200);
  check('the buzz line becomes the verdict', feedText(M)[0] === 'Kim incorrectly answered for −5 points'
    && feedText(M)[1] === 'Buzz Kim Prokofiev Incorrect', feedText(M).slice(0, 2));
  check('wrong answer: Kim locked out, -5 while reading', game(S).locked.includes('Kim')
    && game(S).buzzes[0].pts === -5 && game(S).phase === 'reading');
  check('reading resumed for everyone', [A, K, M].every(c => c.phase === 'reading'));
  check('reading resumes from Kim\'s buzz point', game(S).u0 === kimU);
  check('Kim is locked out on her screen', K.status.text.includes('Locked out') && K.$('mainbtn').disabled);
  K.roomBuzz();
  await advance(50);
  check('a locked-out player cannot buzz', !K.room.myBuzz && game(S).phase === 'reading');
  const before = M.wordIdx;
  await advance(800);
  check('the reveal continues past the buzz point', M.wordIdx > before);

  M.roomBuzz();
  const samU = M.room.myBuzz.u;
  // Kim hears of Sam's buzz at 65 ms; the buzzed state reaches her at about
  // 105 ms. A settings change landing in between must not restart her reveal.
  await advance(45);
  A.settings.wpm = 610; A.roomPillsChanged();
  await advance(330);   // Ann's edit goes out after 300 ms and lands mid-answer
  check('an unrelated state mid-buzz keeps the reveal stopped', K.phase === 'buzzed');
  answer(M, 'Stravinsky');
  await advance(300);
  check('correct: question over on every screen', [A, K, M].every(c => c.phase === 'done'));
  const pts = samU <= powerIdx(A) ? 15 : 10;
  check('Sam scores ' + pts + ', Kim -5', A.room.snap.scores.Sam.pts === pts && A.room.snap.scores.Kim.pts === -5,
    A.room.snap.scores);
  const kRow = logRow(K, 'q0'), sRow = logRow(M, 'q0');
  check('Kim logged a neg with her buzz depth', kRow && kRow.res === 'W' && kRow.room === true
    && Math.abs(kRow.bf - kimU / n(K)) < 0.002, kRow);
  check('Sam logged a correct', sRow && sRow.res === 'C' && sRow.pow === (pts === 15), sRow);
  check('Ann (no buzz, someone got it) logs no stats row', !logRow(A, 'q0'));
  const heard = A.HEARD.find(r => r.id === 'q0');
  check('...but keeps it as heard, with who got it', heard && heard.by === 'Sam' && heard.room === true, heard);
  check('the settings change shows in the feed', feedText(K).includes('Ann changed the reading speed to 610 wpm'));

  // anyone corrects the checker; the feed says who
  K.roomOverride('W');
  await advance(200);
  check('override: Sam marked wrong (-5 during the reading, 0 after)', A.room.snap.scores.Sam.pts === (samU < n(A) ? -5 : 0));
  check('override regrades Sam\'s own row', logRow(M, 'q0').res === 'W');
  check('the feed says who overrode', feedText(M)[0] === 'Kim marked your answer wrong', feedText(M)[0]);
  A.roomOverride('C');
  await advance(200);
  check('override back restores Sam', logRow(M, 'q0').res === 'C' && A.room.snap.scores.Sam.pts === pts);

  console.log('game: Next, a dead question');
  check('the next question is announced and every player has it loaded', game(S).queued && game(S).pre
    && ['Ann', 'Kim', 'Sam'].every(nm => game(S).pre.names.includes(nm)), game(S).pre);
  const tNext = NOW;
  M.roomMain();   // Next, from Sam's screen
  let tFirst = null;
  for (let i = 0; i < 400 && tFirst == null; i++) {
    await advance(1);
    if (game(S).phase === 'reading' && [A, K, M].every(c => c.phase === 'reading' && c.cur.q.id === game(S).q.id)) tFirst = NOW;
  }
  check('Next: reading on every screen within two hops (Sam 25 + Kim 40 ms)', tFirst != null && tFirst - tNext <= 70, tFirst - tNext);
  const g1 = game(S), firstAt = g1.t0 + RRmod.msUntilUnit(1, 0, new Set(g1.meta.slow), 60000 / g1.qcfg.wpm, A.SLOW);
  const lead = firstAt - (tNext + 25);
  check('the first word shows once the slowest screen has the state (measured latency, not the 300 ms cap)',
    lead > 30 && lead < 150, lead);
  {
    const firstU = new Map();
    for (let i = 0; i < 400 && firstU.size < 3; i++) {
      await advance(1);
      for (const c of [A, K, M]) if (!firstU.has(c.name) && c.phase === 'reading' && c.wordIdx > 0) firstU.set(c.name, c.wordIdx);
    }
    check('every screen starts from the first word', [...firstU.values()].every(u => u === 1), [...firstU]);
  }
  check('the finished question is a card in the feed', A.$('chatlog').children.some(el => el.className === 'qh' && /card q0 seen/.test(el.innerHTML)));
  check('...and a history entry (Previous opens it)', A.history.some(h => h.carded && h.snap.q.id === 'q0'));
  const q2 = game(S).q.id;
  check('Next played Sam\'s pick, and it isn\'t a repeat', q2 !== 'q0' && game(S).recent.includes('q0'));
  check('lockouts reset for the new question', !game(S).locked.length && !K.$('mainbtn').disabled);
  await afterStart(S, 0);
  await advance(n(A) * 100 + 300);
  check('the buzz window after the reading (from the clients\' nudges)', game(S).graceEnd != null && M.status.text === 'Buzz window', [game(S).graceEnd, M.status.text]);
  await advance(5300);
  check('dead after the buzz window', [A, K, M].every(c => c.phase === 'done'));
  check('everyone logs a dead', [A, K, M].every(c => (logRow(c, q2) || {}).res === 'D'));
  check('the top row offers Next once it is over', [A, K, M].every(c => c.$('rc-next').textContent === 'Next'
    && !c.$('rc-next').disabled && c.$('rc-buzz').disabled));
  check('the server keeps no timer for any of it', timers.filter(t => t.live && t.server).length === 0);

  console.log('game: prompt, then power');
  A.roomMain();
  await afterStart(S, 300);
  const pi = powerIdx(A);
  await advance((pi - 6) * 100);
  K.roomBuzz();
  await advance(200);
  const end0 = game(S).answerEnd, start0 = game(S).answerStart;
  check('10 seconds to answer', end0 - start0 === 10000);
  await advance(4000);
  answer(K, 'Igor');
  await advance(300);
  check('a prompt starts a fresh 10 seconds', game(S).answerEnd - game(S).answerStart === 10000 && game(S).answerEnd > end0);
  check('prompt goes back to the buzzer', game(S).prompt && K.status.text.startsWith('Prompt')
    && K.$('answerrow').classList.contains('show'));
  check('others see the prompt', M.status.text.includes('prompted') && feedText(M).includes('Kim was prompted'), feedText(M).slice(0, 3));
  answer(K, 'Igor Stravinsky');
  await advance(300);
  const q3 = game(S).q.id;
  check('power: +15 and pow logged', game(S).buzzes[0].pts === 15 && logRow(K, q3).pow === true && logRow(K, q3).res === 'C');

  console.log('game: skip, simultaneous buzz, timeout');
  A.roomMain();
  await afterStart(S, 500);
  check('while reading the top row offers Skip and Buzz', [A, K, M].every(c => c.$('rc-next').textContent === 'Skip'
    && !c.$('rc-next').disabled && !c.$('rc-buzz').disabled && c.$('rc-buzz').textContent === 'Buzz'));
  M.roomBuzz();
  await advance(200);
  answer(M, 'Debussy');
  await advance(300);
  const samBefore = A.room.snap.scores.Sam.pts;
  const skipped = game(S).q.id, qnS = game(S).qn;
  const nqS = game(S).nq;
  K.roomSkip();
  await advance(300);
  check('a neg made before a skip stands', A.room.snap.scores.Sam.pts === samBefore && A.room.snap.scores.Sam.n >= 1,
    [samBefore, A.room.snap.scores.Sam.pts]);
  check('a skipped question is not counted as played', game(S).nq === nqS, [nqS, game(S).nq]);
  check('skip moves on; the negger logs the neg', (logRow(M, skipped) || {}).res === 'W' && game(S).qn === qnS + 1);
  check('the others log nothing for it', !logRow(A, skipped) && !logRow(K, skipped)
    && ![A, K, M].some(c => c.HEARD.some(r => r.id === skipped)));
  const skCard = A.history.find(h => h.snap && h.snap.q.id === skipped);
  check('its card says skipped, with the neg', skCard && A.qhistResult(skCard).text === 'Skipped'
    && M.qhistResult(M.history.find(h => h.snap && h.snap.q.id === skipped)).text === 'Skipped · You −5',
    skCard && [A.qhistResult(skCard).text, M.qhistResult(M.history.find(h => h.snap && h.snap.q.id === skipped)).text]);
  await afterStart(S, 400);
  K.roomBuzz(); M.roomBuzz();
  await advance(300);
  const winner = game(S).buzzer;
  const loser = winner === 'Kim' ? M : K;
  check('one winner of a simultaneous buzz', winner === 'Kim' || winner === 'Sam');
  check('the loser\'s answer box closes', !loser.$('answerrow').classList.contains('show') && !loser.room.myBuzz);
  const W = winner === 'Kim' ? K : M;
  check('skip is disabled while a player is answering', [A, K, M].every(c => c.$('skipbtn').disabled
    && c.$('rc-next').disabled && c.$('rc-next').textContent === 'Skip' && c.$('rc-buzz').disabled));
  const qnAns = game(S).qn;
  loser.roomSkip(); A.roomSkip();
  await advance(300);
  check('a skip mid-answer is ignored', game(S).qn === qnAns && game(S).phase === 'buzzed' && game(S).buzzer === winner);
  W.$('answerinput').value = 'Debus'; W.roomTyping();
  await advance(8400);
  check('still answering at 9 s', game(S).buzzer === winner);
  W.$('answerinput').value = 'Debussy'; W.roomTyping();
  await advance(1500);
  check('answer timeout judges the typed text', game(S).buzzes.at(-1).name === winner
    && game(S).buzzes.at(-1).said === 'Debussy', game(S).buzzes.at(-1));
  check('a wrong timed-out answer locks out', game(S).locked.includes(winner) && game(S).phase === 'reading');

  console.log('the server sleeps; players come and go');
  const scoresBefore = JSON.stringify(A.room.snap.scores), qnNow = game(S).qn;
  check('room state fits the socket attachment', S.attBytes() > 0 && S.attBytes() < 16384, S.attBytes());
  S.hibernate();
  A.$('chatinput').value = 'still here?'; A.roomChatSend();
  await advance(200);
  check('woken from sleep, the room carries on (state from the sockets)', game(S).qn === qnNow
    && JSON.stringify(A.room.snap.scores) === scoresBefore && feedText(K)[0] === 'Ann still here?', [game(S).qn, qnNow, feedText(K)[0]]);

  console.log('live chat');
  A.$('chatinput').value = 'go'; A.roomChatTyping();
  await advance(40);
  A.$('chatinput').value = 'good g'; A.roomChatTyping();   // inside 100 ms: goes out with the next send
  await advance(200);
  check('others see a message as it is typed', feedText(K)[0] === 'Ann good g' && /flive/.test(K.$('chatlog').children[0].className),
    feedText(K)[0]);
  check('...not twice, and not on your own screen', feedText(K).filter(t => t.startsWith('Ann go')).length === 1 && !A.room.chatLive.size);
  K.$('chatinput').value = 'hi'; K.roomChatSend();
  await advance(200);
  A.$('chatinput').value = 'good game'; A.roomChatSend(); A.roomChatClose();
  await advance(200);
  check('the sent message takes its live line\'s place', feedText(M)[0] === 'Kim hi' && feedText(M)[1] === 'Ann good game'
    && !/flive/.test(M.$('chatlog').children[1].className) && !M.room.chatLive.size, feedText(M).slice(0, 3));
  check('...once', feedText(M).filter(t => t === 'Ann good game').length === 1);
  A.$('chatinput').value = 'nev'; A.roomChatTyping();
  await advance(200);
  const sawNev = feedText(M)[0] === 'Ann nev';
  A.roomChatClose();
  await advance(200);
  check('closing the box without sending removes it', sawNev && !feedText(M).includes('Ann nev') && !M.room.chatLive.size);
  M.$('chatinput').value = 'brb'; M.roomChatTyping();
  await advance(200);
  const sawBrb = feedText(K)[0] === 'Sam brb';
  M.netDrop();
  await advance(300);
  check('a dropped tab takes its half-typed message with it', sawBrb && !feedText(K).includes('Sam brb'));
  await advance(3000);
  M.$('chatinput').value = '';

  const L = makeClient(S, 'Lee', { skew: 99999, lat: 60 });
  await advance(1200);
  check('a late joiner loads the live question', L.cur && L.cur.q.id === A.cur.q.id && L.phase === A.phase, [L.phase, A.phase]);
  await advance(300);
  check('late joiner catches up to the clock', Math.abs(L.wordIdx - A.wordIdx) <= 1, [L.wordIdx, A.wordIdx]);
  check('late joiner gets the scoreboard', L.room.snap.scores.Kim != null);
  check('late joiner gets the feed, with earlier questions as cards to load', L.$('chatlog').children.some(el => /card q0 lazy/.test(el.innerHTML))
    && feedText(L).includes('Ann still here?'));
  check('late joiner mirrors the room\'s settings', L.settings.wpm === 610);

  const K2 = makeClient(S, 'Kim', { lat: 30 });
  await advance(1500);
  check('a second Kim is renamed', K2.room.name === 'Kim 2' && A.room.roster.has('Kim 2'));
  const kimName = K.room.name;
  K.netDrop();
  await advance(3000);
  check('a dropped connection rejoins under the same name', K.room.name === kimName && K.room.roster.has('Kim')
    && !A.room.roster.has('Kim 3'), [K.room.name, [...A.room.roster.keys()]]);
  K2.roomLeave(false);
  await advance(300);
  check('leaving shows in the feed', feedText(A).includes('Kim 2 left the game'));

  console.log('settings, pause, next');
  const kSaves = K.saves;
  K.settings.wpm = 320; K.filters.cats.clear(); K.filters.cats.add('History');
  K.savePrefs();
  await advance(1500);
  check('a player\'s edit reaches everyone', A.settings.wpm === 320 && [...A.filters.cats].join() === 'History'
    && M.settings.wpm === 320, [A.settings.wpm, [...A.filters.cats]]);
  check('...and their queues follow the room', M.queues > 0 && A.queues > 0);
  check('a player\'s own saved settings are untouched', K.saves === kSaves);
  check('the feed words it', feedText(A).includes('Kim changed the reading speed to 320 wpm') && feedText(A).includes('Kim updated the categories'));
  check('a new scope announces a new next question, and everyone loads it', !!game(S).queued && !!game(S).pre
    && ['Ann', 'Kim', 'Sam', 'Lee'].every(nm => game(S).pre.names.includes(nm)),
    [game(S).queued, game(S).pre && game(S).pre.names]);
  K.settings.wpm = 9999; K.savePrefs();
  await advance(1500);
  check('the server clamps settings', A.settings.wpm === 700);
  K.settings.wpm = 600; K.savePrefs();
  await advance(1500);

  if (game(S).phase === 'done') A.roomNext(); else A.roomSkip();
  await afterStart(S, 1100);
  M.roomPause();
  await advance(200);
  const pz = K.wordIdx;
  await advance(800);
  check('a player pauses every screen', K.phase === 'paused' && K.wordIdx === pz && feedText(A).includes('Sam paused the game'));
  K.roomBuzz();
  await advance(200);
  check('no buzzing while paused', !K.room.myBuzz && game(S).phase === 'paused');
  A.roomPause();
  await advance(800);
  check('anyone resumes, from the pause point', K.phase === 'reading' && K.wordIdx > pz && feedText(M).includes('Ann unpaused the game'));
  M.roomBuzz(); await advance(200); answer(M, 'Stravinsky'); await advance(300);
  check('question over', game(S).phase === 'done');
  const qnDone = game(S).qn;
  K.roomNext(); M.roomNext();
  await advance(400);
  check('two Next presses advance once', game(S).qn === qnDone + 1, [qnDone, game(S).qn]);

  console.log('the first player leaves; the room carries on');
  A.roomLeave(false);
  await advance(500);
  check('leaving drops only Ann', A.room === null && K.room && M.room && L.room && !M.room.roster.has('Ann'));
  check('leaving restores Ann\'s own settings', A.settings.wpm === 600 && A.filters.cats.size === 0);
  await afterStart(S, 300);
  L.roomBuzz(); await advance(300);
  L.netDrop();   // the buzzer drops mid-answer
  await advance(400);
  check('a buzzer who vanishes is judged on what they typed', game(S).phase !== 'buzzed' && game(S).buzzes.at(-1).name === 'Lee');
  await advance(3000);
  check('...and rejoins as themselves', L.room.name === 'Lee' && K.room.roster.has('Lee'));

  /* ---- picks ---- */
  console.log('picks');
  S = makeServer();
  const P = makeClient(S, 'Pat', { lat: 10, roomName: 'picks', order: [3, 4, 5, 6, 7] });
  const Q = makeClient(S, 'Quinn', { lat: 10, roomName: 'picks', order: [5, 6, 7, 8, 9] });
  await advance(800);
  P.roomMain();
  await advance(300);
  check('Next plays the presser\'s first pick and announces their second', game(S).q.id === 'q3' && game(S).queued.id === 'q4');
  await afterStart(S, 200);
  P.roomSkip(); await advance(300);
  check('the announced question comes next, whoever presses', game(S).q.id === 'q4', game(S).q.id);
  Q.roomSkip(); await advance(300);
  const played = new Set([game(S).q.id, ...game(S).recent]);
  check('no question twice', played.size === game(S).recent.length + 1, [...played]);
  Q.roomSkip(); await advance(300); Q.roomSkip(); await advance(300); Q.roomSkip(); await advance(300); Q.roomSkip(); await advance(300);
  P.roomSkip(); await advance(300); P.roomSkip(); await advance(300); P.roomSkip(); await advance(300);
  check('out of questions: the room says so', game(S).phase === 'idle' && game(S).ended && /No questions left/.test(P.$('qtext').innerHTML), [game(S).phase, P.$('qtext').innerHTML]);

  /* ---- reading clock: each unit on time ---- */
  console.log('alone in a room');
  S = makeServer();
  const O = makeClient(S, 'Solo', { roomName: 'alone' });
  await advance(823);   // off the 50ms frame grid, so a frame-tick reveal would show late
  O.roomMain();
  await afterStart(S, 0);
  {
    const g = game(S), lates = [];
    let last = O.wordIdx;
    for (let i = 0; i < 600; i++) {
      await advance(1);
      if (O.wordIdx !== last) {
        last = O.wordIdx;
        lates.push(NOW - (g.t0 + RRmod.msUntilUnit(last, g.u0, O.cur.slow, 60000 / g.qcfg.wpm, O.SLOW)));
      }
    }
    check('each unit shows when it is due on the room clock (≤ 2 ms late)', lates.length > 3 && lates.every(d => d >= 0 && d <= 2), lates.slice(0, 8));
  }
  O.roomBuzz(); await advance(100); answer(O, 'Debussy'); await advance(200);
  check('alone: a neg ends the question (nobody left to buzz)', game(S).phase === 'done' && O.phase === 'done');
  O.roomLeave(false);
  await advance(200);
  check('the last player leaving leaves no sockets', S.conns.every(c => !c.live));

  /* ---- server-only: input checks ---- */
  console.log('room server input checks');
  {
    const g = new GAME();
    g.setCfg('a', { wpm: 50, sent: -3, cats: 'x', set: 'nope' });
    check('settings are clamped and typed', g.cfg.wpm === 120 && g.cfg.sent === 0 && Array.isArray(g.cfg.cats) && g.cfg.set === null);
    check('oversized settings are refused', !g.setCfg('a', { cats: Array(5000).fill('Literature') }));
    check('a bad report is ignored', g.loaded('a', 0, null, NOW, ['a'], 100) === false);
    const big = new GAME();
    for (let i = 0; i < 400; i++) big.chat('a', 'x'.repeat(300));
    check('the stored state stays under the attachment cap', big.serialize().length <= 12000, big.serialize().length);
  }

  console.log('\n' + pass + ' passed, ' + fail + ' failed');
  process.exit(fail ? 1 : 0);
})().catch(e => { console.error(e); process.exit(1); });
