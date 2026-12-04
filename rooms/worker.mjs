// rooms/worker.mjs — the reader's multiplayer room server (Cloudflare
// Worker + one Durable Object per named room). Deploy: rooms/README.md.
//
// SERVER-AUTHORITATIVE: the room's Durable Object runs the game — the
// reading clock, buzz arbitration, the answer checker, scores, the room
// feed. Nobody hosts: players come and go and the room carries on. (The
// first version ran the game in a host's browser tab on qb-scorekeeper's
// payload-blind relay; every Next and every verdict made two extra hops
// through that tab, and closing it ended the room. History: docs/rooms.md.)
//
// What the DO does NOT do, by design:
//   - pick questions. Filters, the distribution, set order and unseen-first
//     live in reader.js; whoever presses Next sends a few picks from their
//     own queue (every player's queue follows the room's shared settings),
//     and the DO plays the first one not played recently.
//   - load question text. Every client loads the question itself (it has
//     to, to show it) and reports what the server needs to know about it:
//     its unit count, note-run units, power position and answerline
//     (`meta`). The first report wins. Players report the NEXT question
//     as soon as they have prefetched it, so Next starts reading at once.
//   - write storage. The room's state rides on its sockets' attachments
//     (serializeAttachment survives hibernation and isn't billed), so a
//     room costs no storage rows at all; it disappears with its last
//     player.
//   - keep timers. Deadlines (loading cap, end of reading, the buzz
//     window after it, answer time) are checked whenever a message comes
//     in, and every client sends {t:'tick'} when its synced clock passes
//     the next one; the DO acts on its own clock, so a client can't end
//     anything early. A pending setTimeout would keep the DO awake (billed
//     duration) for the whole question; with ticks it sleeps between
//     messages. The one timer is the buzz collection window (<= 200 ms).
//
// Protocol (JSON text frames). Client -> DO:
//   {t:'sync', c}                     clock probe -> {t:'sync', c, s}
//   {t:'pong', n, ts}                 RTT sample (answers {t:'ping'})
//   {t:'next', picks}                 start the next question; picks =
//                                     [{id, voice}] from the presser's queue
//   {t:'skip', picks}                 void this question (negs stand) and start the next
//   {t:'pause', u}                    pause / resume (u: voice position)
//   {t:'up', picks}                   no next question is announced (the
//                                     scope changed): propose one
//   {t:'pre', id, sent, meta}         the upcoming question is loaded here
//   {t:'ready', qn, meta}             the loading question is loaded here
//   {t:'buzz', u}                     u = reveal units visible when pressed
//   {t:'typing', text}                the buzzer's answer as typed
//   {t:'answer', text}                submit
//   {t:'override', res}               'C'|'W' on the finished question's
//                                     last answer (the checker isn't perfect)
//   {t:'cfg', cfg}                    shared settings (reader.js prefsObject
//                                     keys in ROOM_CFG_KEYS)
//   {t:'chat', text}
//   {t:'chat_typing', text}           the chat box as typed ('' = cleared);
//                                     relayed, never stored
//   {t:'tick'}                        a deadline has passed on my clock
//   {t:'ended'}                       read-aloud: the audio finished here
// DO -> client:
//   {t:'welcome', name, state}        name = the one you got (deduped)
//   {t:'state', state}                after every change
//   {t:'buzz_pending', name, u}       first buzz arrival: stop the reveal
//   {t:'rejected'}                    your buzz lost (or buzzers were shut)
//   {t:'typing', name, text}          the buzzer's live answer
//   {t:'chat_typing', name, text}     a chat message as it's typed (qbreader's
//                                     live chat); its {t:'chat'} feed line
//                                     takes its place, '' removes it
//   {t:'ping', n, ts}                 RTT probe
//   {t:'full'}                        the room is full (socket closes)

import { ROOM_RE, Game, cleanMeta, cleanName, START_MAX_MS, JITTER_MS, MAX_WINDOW_MS, MAX_COMP_MS, RTT_SAMPLES,
  MAX_PLAYERS, NAME_MAX, MSG_BYTES } from './game.mjs';

const CORS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET, OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type',
};

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (request.method === 'OPTIONS') return new Response(null, { headers: CORS });
    const m = url.pathname.match(/^\/rooms\/([^/]+)\/ws$/);
    if (m) {
      const name = decodeURIComponent(m[1]);
      if (!ROOM_RE.test(name)) return new Response('bad room name', { status: 400, headers: CORS });
      return env.ROOMS.get(env.ROOMS.idFromName(name)).fetch(request);
    }
    return new Response('Library of Stock reader rooms', { headers: CORS });
  },
};

/* ---------- the Durable Object ---------- */
export class ReaderRoom {
  constructor(ctx, env) {
    this.ctx = ctx;
    this.env = env || {};
    this.game = null;
    this.cands = null;     // buzz collection window: [{ws, name, u, adj}]
    this.now = this.env.NOW || (() => Date.now());
    this.later = this.env.LATER || ((fn, ms) => setTimeout(fn, ms));
  }

  sockets() { return this.ctx.getWebSockets().filter(ws => { const a = this.att(ws); return a && a.name && !a.gone; }); }
  att(ws) { try { return ws.deserializeAttachment() || {}; } catch (e) { return {}; } }
  setAtt(ws, a) { try { ws.serializeAttachment(a); } catch (e) { /* closing */ } }
  players() { return [...new Set(this.sockets().map(ws => this.att(ws).name))]; }

  // Woken from hibernation: the room's state is on the sockets.
  load() {
    if (this.game) return this.game;
    let best = null;
    for (const ws of this.ctx.getWebSockets()) {
      const a = this.att(ws);
      if (a.room) { try { const g = JSON.parse(a.room); if (!best || g.seq > best.seq) best = g; } catch (e) {} }
    }
    this.game = new Game(best);
    return this.game;
  }
  persist() {
    const s = this.game.serialize();
    for (const ws of this.ctx.getWebSockets()) {
      const a = this.att(ws);
      if (!a.name || a.gone) continue;
      a.room = s;
      this.setAtt(ws, a);
    }
  }
  send(ws, obj) { try { ws.send(JSON.stringify(obj)); } catch (e) { /* closing */ } }
  broadcast(obj, except) {
    const msg = JSON.stringify(obj);
    for (const ws of this.sockets()) if (ws !== except) { try { ws.send(msg); } catch (e) { /* closing */ } }
  }
  publish() {
    const players = this.players();
    this.broadcast({ t: 'state', state: this.game.snapshot(players) });
    this.persist();
  }

  // Reading starts this far ahead: long enough for the state to reach the
  // slowest screen before the first word, and no longer.
  lead() {
    let worst = 0;
    for (const ws of this.sockets()) {
      const r = rttOf(this.att(ws));
      if (r == null) return START_MAX_MS;
      worst = Math.max(worst, r);
    }
    return Math.min(START_MAX_MS, Math.round(worst / 2) + JITTER_MS);
  }
  buzzWindow() {
    let w = 0;
    for (const ws of this.sockets()) { const r = rttOf(this.att(ws)); if (r != null) w = Math.max(w, Math.min(r, MAX_WINDOW_MS)); }
    return w;
  }
  ping(ws) {
    const a = this.att(ws);
    a.pingN = (a.pingN || 0) + 1; a.pingTs = this.now();
    this.setAtt(ws, a);
    this.send(ws, { t: 'ping', n: a.pingN, ts: a.pingTs });
  }

  async fetch(request) {
    if (request.headers.get('Upgrade') !== 'websocket') return new Response('expected websocket', { status: 426 });
    const url = new URL(request.url);
    const pair = new WebSocketPair();
    const [client, server] = Object.values(pair);
    this.ctx.acceptWebSocket(server);
    this.accept(server, url.searchParams.get('name'), url.searchParams.get('cid'));
    return new Response(null, { status: 101, webSocket: client });
  }

  // A new socket (split out of fetch so tests can drive it). cid = the
  // browser tab's id: a tab reconnecting after a network drop replaces its
  // old socket (which may not have closed yet) and keeps its name.
  accept(ws, wanted, cid) {
    const g = this.load();
    cid = cid ? String(cid).slice(0, 32) : null;
    let again = null;
    if (cid) for (const old of this.sockets()) {
      const oa = this.att(old);
      if (oa.cid !== cid) continue;
      again = oa.name;
      oa.gone = true; this.setAtt(old, oa);
      try { old.close(1000, 'replaced'); } catch (e) {}
    }
    const taken = new Set(this.players());
    if (taken.size >= MAX_PLAYERS) {
      this.setAtt(ws, { gone: true });
      this.send(ws, { t: 'full' });
      try { ws.close(1008, 'room full'); } catch (e) {}
      return;
    }
    const base = again || cleanName(wanted);
    let name = base, k = 2;
    while (taken.has(name)) name = base.slice(0, NAME_MAX - 3) + ' ' + k++;
    this.setAtt(ws, { name, cid });
    if (!again) g.join(name);
    const players = this.players();
    this.persist();
    this.send(ws, { t: 'welcome', name, state: g.snapshot(players) });
    this.broadcast({ t: 'state', state: g.snapshot(players) }, ws);
    this.ping(ws);
  }

  async webSocketMessage(ws, raw) {
    if (typeof raw !== 'string' || raw.length > MSG_BYTES) return;
    let m;
    try { m = JSON.parse(raw); } catch (e) { return; }
    if (!m || typeof m.t !== 'string') return;
    const a = this.att(ws);
    if (!a.name || a.gone) return;
    const now = this.now();
    if (m.t === 'sync') { this.send(ws, { t: 'sync', c: m.c, s: now }); return; }
    if (m.t === 'pong') {
      if (m.n === a.pingN && a.pingTs) {
        a.rtts = [...(a.rtts || []), now - a.pingTs].slice(-RTT_SAMPLES);
        a.pingTs = null;
        this.setAtt(ws, a);
      }
      return;
    }
    const g = this.load();
    const name = a.name;
    const players = this.players();
    const lead = this.lead();
    let changed = g.advance(now, players, lead);

    switch (m.t) {
      case 'tick': break;
      case 'next': changed = g.next(name, m.picks, now, players, lead) || changed; if (g.q) this.pingAll(); break;
      case 'up': changed = g.upcoming(m.picks) || changed; break;
      case 'skip': changed = g.skip(name, m.picks, now, players, lead) || changed; break;
      case 'pause': changed = g.pause(name, m.u, now, lead) || changed; break;
      case 'pre': changed = g.preloaded(name, m.id, m.sent, m.meta, now, players, lead) || changed; break;
      case 'ready': changed = g.loaded(name, m.qn, cleanMeta(m.meta), now, players, lead) || changed; break;
      case 'ended': changed = g.ended_(now) || changed; break;
      case 'answer': changed = g.answer(name, m.text, now, players, lead) || changed; break;
      case 'override': changed = g.override(name, m.res) || changed; break;
      case 'cfg': changed = g.setCfg(name, m.cfg) || changed; break;
      case 'typing': {
        g.setTyping(name, m.text);   // always kept: a time-out judges the latest
        if (now - (a.typingAt || 0) < 80) break;
        a.typingAt = now; this.setAtt(ws, a);
        this.broadcast({ t: 'typing', name, text: String(m.text || '').slice(0, 300) }, ws);
        break;
      }
      case 'chat': {
        // Flooding: the message is dropped, and so is its live line.
        if (now - (a.chatAt || 0) < 250) { this.broadcast({ t: 'chat_typing', name, text: '' }, ws); break; }
        a.chatAt = now; this.setAtt(ws, a);
        changed = g.chat(name, m.text) || changed;
        break;
      }
      case 'chat_typing': {
        // Relayed as is, never stored. Readers send at most every 100 ms;
        // anything faster is dropped, except a clear.
        const text = String(m.text || '').slice(0, 300);
        if (text && now - (a.chatTypAt || 0) < 50) break;
        a.chatTypAt = now; this.setAtt(ws, a);
        this.broadcast({ t: 'chat_typing', name, text }, ws);
        break;
      }
      case 'buzz': this.buzz(ws, name, m.u, now); break;
    }
    if (changed) this.publish();
  }

  pingAll() { for (const ws of this.sockets()) this.ping(ws); }

  // Latency-equalized arbitration (qb-scorekeeper's): the first buzz opens
  // a window as long as the slowest player's round trip (<= 200 ms); every
  // buzz in it competes on estimated press time (arrival - RTT/2).
  buzz(ws, name, u, now) {
    const g = this.game;
    const claim = Number.isInteger(u) && u >= 0 ? u : null;
    const adj = now - Math.min(MAX_COMP_MS, (rttOf(this.att(ws)) || 0) / 2);
    if (this.cands) {
      if (!g.locked.includes(name) && !this.cands.some(c => c.name === name)) this.cands.push({ ws, name, u: claim, adj });
      else this.send(ws, { t: 'rejected' });
      return;
    }
    if (!g.canBuzz(name)) { this.send(ws, { t: 'rejected' }); return; }
    g.buzzPending(now);
    this.cands = [{ ws, name, u: claim, adj }];
    this.broadcast({ t: 'buzz_pending', name, u: claim });
    this.later(() => this.resolveBuzz(), this.buzzWindow());
  }
  resolveBuzz() {
    const cands = this.cands || [];
    this.cands = null;
    const g = this.load();
    const live = new Set(this.players());
    const ok = cands.filter(c => live.has(c.name)).sort((x, y) => x.adj - y.adj);
    for (const c of ok.slice(1)) this.send(c.ws, { t: 'rejected' });
    if (!ok.length || !g.buzzWin(ok[0].name, ok[0].u, this.now())) {
      g.buzzCancel();
      for (const c of ok.slice(0, 1)) this.send(c.ws, { t: 'rejected' });
    }
    this.publish();
  }

  async webSocketClose(ws) { this.gone(ws); }
  async webSocketError(ws) { this.gone(ws); }
  gone(ws) {
    const a = this.att(ws);
    if (!a.name || a.gone) return;
    a.gone = true; this.setAtt(ws, a);
    this.broadcast({ t: 'chat_typing', name: a.name, text: '' });   // a half-typed message goes with its tab
    const g = this.load();
    // Another tab of the same name keeps the player in the room.
    if (this.players().includes(a.name)) return;
    g.leave(a.name, this.players());
    const now = this.now(), players = this.players();
    g.advance(now, players, this.lead());
    // The buzzer left mid-answer: judge what they had typed.
    if (g.phase === 'buzzed' && g.buzzer === a.name) g.judge(a.name, g.typing, now, players, this.lead());
    if (players.length) this.publish();
  }
}

function rttOf(a) {
  const s = (a && a.rtts) || [];
  if (!s.length) return null;
  const v = [...s].sort((x, y) => x - y);
  return v[Math.floor(v.length / 2)];
}
