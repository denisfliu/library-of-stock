/* db.js — the database pages (db/, built by lib/render/build_db.py).

   qbreader's Database section rebuilt on our mirror: search, set list,
   set, packet, tossup, bonus and frequency-list pages. No server: every
   page reads the R2 data plane (lib/mirror/publish.py) — the catalog for
   filters, sorting and counts, set shards for question text, and the
   search index + frequency lists from lib/mirror/db_index.py, matched by
   lib/js/db_engine.js. Searches match whole words (phrases: consecutive
   words); qbreader's regex, case-sensitive and substring matching need
   its server and are left out, as are question stats, stars and Report
   Question (qbreader accounts).

   Behaviour otherwise follows qbreader/website client/db/* (MIT): the
   same URLs and parameters, highlighting, pagination, downloads and card
   layout. Files are fetched with ?v=<manifest hash> so a page never mixes
   two publishes. localStorage['qbdb-data'] points the pages at another
   copy of the bucket (e.g. a local server over mirror/publish/). */
(function () {
  'use strict';

  const $ = id => document.getElementById(id);
  const VIEW = document.body.dataset.view;
  const DB = document.body.dataset.root + 'db/';
  const TAX = window.QB_TAXONOMY;
  const CATS = Object.keys(TAX.subs);
  const SUB_CAT = {}, ALT_CAT = {};
  for (const c of CATS) {
    for (const s of TAX.subs[c]) SUB_CAT[s] = c;
    for (const a of TAX.alts[c] || []) ALT_CAT[a] = c;
  }
  const E = window.DBEngine;
  const BASE = (() => {
    try { const v = localStorage.getItem('qbdb-data'); if (v) return v.replace(/\/+$/, ''); } catch (e) { /* default */ }
    return QDATA_BASE;   // lib/js/qdata.js
  })();

  // shared/constants.js + DifficultyDropdown.jsx
  const DIFFICULTIES = [
    [0, 'Pop Culture'], [1, 'Middle School'], [2, 'Easy High School'], [3, 'Regular High School'],
    [4, 'Hard High School'], [5, 'National High School'], [6, '● / Easy College'],
    [7, '●● / Medium College'], [8, '●●● / Regionals College'], [9, '●●●● / Nationals College'], [10, 'Open'],
  ];
  const MAX_QUERY_RETURN_LENGTH = 10000;

  const esc = s => String(s == null ? '' : s).replace(/[&<>"']/g,
    c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

  // ---- data plane ------------------------------------------------------------

  const STALE = 'The database was updated while this page was open. Please reload the page.';
  const once = new Map();
  function memo(key, fn) { if (!once.has(key)) once.set(key, fn().catch(e => { once.delete(key); throw e; })); return once.get(key); }

  const manifest = () => memo('manifest', async () => {
    const r = await fetch(BASE + '/manifest.json', { cache: 'no-cache' });
    if (!r.ok) throw new Error('The question data could not be loaded.');
    return r.json();
  });
  // A published file, at the version the manifest names (null if absent).
  async function file(rel, kind) {
    const m = await manifest();
    const info = m.files[rel];
    if (!info) return null;
    const r = await fetch(BASE + '/' + rel + '?v=' + info.sha256.slice(0, 12));
    if (r.status === 404) throw new Error(STALE);
    if (!r.ok) throw new Error('The question data could not be loaded.');
    return kind === 'bin' ? r.arrayBuffer() : r.json();
  }

  const catalog = () => memo('catalog', async () => {
    const C = await file('catalog.json');
    // set.name DESC (get-query.js sort) as a rank per set index
    const byName = C.sets.map((s, i) => i).sort((a, b) => {
      const x = C.sets[a].name, y = C.sets[b].name;
      return x < y ? 1 : x > y ? -1 : 0;
    });
    C.nameRank = new Int32Array(C.sets.length);
    byName.forEach((si, rank) => { C.nameRank[si] = rank; });
    return C;
  });
  // question id -> [table, row]
  const idIndex = () => memo('ids', async () => {
    const C = await catalog(), m = new Map();
    C.tossups.id.forEach((id, i) => m.set(id, ['tossup', i]));
    C.bonuses.id.forEach((id, i) => m.set(id, ['bonus', i]));
    return m;
  });

  // Set shards: the whole set's API-shaped docs; a few kept in memory.
  const SHARD_KEEP = 16, shards = new Map();
  function setShard(slug) {
    if (shards.has(slug)) { const p = shards.get(slug); shards.delete(slug); shards.set(slug, p); return p; }
    const p = file('sets/' + slug + '.json').then(data => {
      if (!data) throw new Error(STALE);
      data.byId = new Map();
      for (const pk of data.packets) for (const q of [...pk.tossups, ...pk.bonuses]) data.byId.set(q._id, q);
      return data;
    });
    p.catch(() => shards.delete(slug));
    shards.set(slug, p);
    while (shards.size > SHARD_KEEP) shards.delete(shards.keys().next().value);
    return p;
  }
  // Result cards: one small file per packet (dbdocs/), kept for the page.
  const packetDocs = new Map();
  function packetFile(slug, number) {
    const rel = 'dbdocs/' + slug + '/' + number + '.json';
    if (!packetDocs.has(rel)) {
      const p = file(rel).then(data => {
        if (!data) throw new Error(STALE);
        data.byId = new Map([...data.tossups, ...data.bonuses].map(q => [q._id, q]));
        return data;
      });
      p.catch(() => packetDocs.delete(rel));
      packetDocs.set(rel, p);
    }
    return packetDocs.get(rel);
  }
  async function docsFor(C, table, rows) {
    const cols = table === 'tossup' ? C.tossups : C.bonuses;
    const where = r => [C.sets[cols.set[r]].slug, cols.packet[r]];
    const keys = [...new Set(rows.map(r => where(r).join('\n')))];
    const loaded = new Map(await Promise.all(keys.map(async k => [k, await packetFile(...k.split('\n'))])));
    return rows.map(r => {
      const doc = loaded.get(where(r).join('\n')).byId.get(cols.id[r]);
      if (!doc) throw new Error(STALE);
      return doc;
    });
  }

  // Search index: one shard per word, or a word file for very common words.
  const indexMeta = () => memo('meta', () => file('dbindex/meta.json'));
  const binFiles = new Map();
  async function wordEntry(meta, word) {
    const big = meta.big[word];
    const rel = big !== undefined ? 'dbindex/w' + String(big).padStart(4, '0') + '.bin'
      : 'dbindex/s' + String(E.shardOf(word, meta.shards)).padStart(4, '0') + '.bin';
    if (!binFiles.has(rel)) {
      const p = file(rel, 'bin').then(buf => { if (!buf) throw new Error(STALE); return E.parseShard(buf); });
      p.catch(() => binFiles.delete(rel));
      binFiles.set(rel, p);
    }
    return (await binFiles.get(rel)).get(word) || null;
  }

  // routes/validators/category-bundle.js
  function expandBundle(categories, subcategories, alternateSubcategories) {
    const cats = (categories || []).filter(c => TAX.subs[c]);
    const subs = (subcategories || []).filter(s => SUB_CAT[s]);
    const alts = (alternateSubcategories || []).filter(a => ALT_CAT[a]);
    if (!cats.length && !subs.length && !alts.length) return null;
    for (const s of subs) if (!cats.includes(SUB_CAT[s])) cats.push(SUB_CAT[s]);
    for (const a of alts) if (!cats.includes(ALT_CAT[a])) cats.push(ALT_CAT[a]);
    for (const c of cats) if (!TAX.subs[c].some(s => subs.includes(s))) subs.push(...TAX.subs[c]);
    for (const c of cats) { const ca = TAX.alts[c] || []; if (!ca.some(a => alts.includes(a))) alts.push(...ca); }
    return { cats: new Set(cats), subs: new Set(subs), alts: new Set(alts) };
  }

  // /api/set-list?expand=true&includeCounts=true
  async function setList() {
    const C = await catalog();
    const tc = new Int32Array(C.sets.length), bc = new Int32Array(C.sets.length);
    for (const si of C.tossups.set) tc[si]++;
    for (const si of C.bonuses.set) bc[si]++;
    return C.sets.map((s, i) => ({ _id: s.id, setName: s.name, difficulty: s.difficulty, standard: s.standard,
      packetsCount: s.packets, tossupsCount: tc[i], bonusesCount: bc[i] }));
  }
  // /api/packet-list?expand=true&setId=
  async function packetList(setId) {
    const C = await catalog();
    const s = C.sets.find(x => x.id === setId);
    if (!s) return { packetList: [], setName: null };
    const data = await setShard(s.slug), ids = new Map(s.packet_ids || []);
    return {
      setName: s.name,
      packetList: data.packets.map(pk => ({ _id: ids.get(pk.number), packetName: pk.name, packetNumber: pk.number,
        tossupCount: pk.tossups.length, bonusCount: pk.bonuses.length })),
    };
  }
  // /api/packet?_id=
  async function packetById(_id) {
    const C = await catalog();
    for (const s of C.sets) {
      const hit = (s.packet_ids || []).find(([, id]) => id === _id);
      if (!hit) continue;
      const pk = await packetFile(s.slug, hit[0]);
      const any = pk.tossups[0] || pk.bonuses[0];
      return { tossups: pk.tossups, bonuses: pk.bonuses,
        packet: { _id, name: any && any.packet ? any.packet.name : String(hit[0]), number: hit[0], set: { _id: s.id, name: s.name } } };
    }
    return null;
  }
  // /api/tossup?_id=, /api/bonus?_id=
  async function questionById(type, _id) {
    const hit = (await idIndex()).get(_id);
    if (!hit || hit[0] !== type) return null;
    return (await docsFor(await catalog(), type, [hit[1]]))[0];
  }

  /* /api/query, answered in the browser. p: the page's parameters. */
  async function runQuery(p) {
    const C = await catalog();
    const q = { words: E.words((p.q || '').trim()), searchType: p.searchType || 'all', ignoreWordOrder: !!p.ignoreWordOrder };
    let marks = null;
    if (q.words.length) {
      const meta = await indexMeta();
      if (!meta || meta.tossups !== C.tossups.id.length || meta.bonuses !== C.bonuses.id.length) throw new Error(STALE);
      const needed = E.neededWords(q);
      const entries = new Map(await Promise.all(needed.map(async w => [w, await wordEntry(meta, w)])));
      marks = { tossup: E.match(q, 'tossup', meta.tossups, entries), bonus: E.match(q, 'bonus', meta.bonuses, entries) };
    }
    const diffs = new Set((p.difficulties || []).map(Number));
    const bundle = expandBundle(p.categories, p.subcategories, p.alternateSubcategories);
    const minYear = p.minYear === '' || p.minYear == null ? null : Number(p.minYear);
    const maxYear = p.maxYear === '' || p.maxYear == null ? null : Number(p.maxYear);
    const names = (p.setName || '').split(',').map(s => s.trim().toLowerCase()).filter(Boolean);
    const setOK = C.sets.map(s => (!names.length || names.some(n => s.name.toLowerCase().includes(n)))
      && (minYear == null || s.year >= minYear) && (maxYear == null || s.year <= maxYear));
    const power = p.powermarkOnly ? Uint8Array.from(atob((await indexMeta()).power), ch => ch.charCodeAt(0)) : null;
    const perPage = Math.min(Math.max(1, Number(p.maxReturnLength) || 25), MAX_QUERY_RETURN_LENGTH);
    const maxPage = Math.floor(MAX_QUERY_RETURN_LENGTH / perPage);

    async function table(name, cols, page) {
      if (p.questionType && p.questionType !== 'all' && p.questionType !== name) return { count: 0, questionArray: [] };
      if (name === 'bonus' && power) return { count: 0, questionArray: [] };   // power marks are tossup-only
      const mark = marks && marks[name];
      const cv = C.category_values, sv = C.subcategory_values, av = C.alternate_subcategory_values;
      const rows = [];
      for (let i = 0; i < cols.id.length; i++) {
        if (mark && !mark[i]) continue;
        if (!setOK[cols.set[i]]) continue;
        if (diffs.size && !diffs.has(cols.difficulty[i])) continue;
        if (bundle) {
          const c = cols.category[i], s = cols.subcategory[i], a = cols.alternate_subcategory[i];
          if (c < 0 || !bundle.cats.has(cv[c]) || s < 0 || !bundle.subs.has(sv[s])) continue;
          if (a >= 0 && !bundle.alts.has(av[a])) continue;
        }
        if (power && !(power[i >> 3] & (1 << (i & 7)))) continue;
        rows.push(i);
      }
      const count = rows.length;
      let pageRows;
      if (p.randomize) {
        for (let k = 0; k < Math.min(perPage, count); k++) {
          const j = k + Math.floor(Math.random() * (count - k));
          [rows[k], rows[j]] = [rows[j], rows[k]];
        }
        pageRows = rows.slice(0, Math.min(perPage, count));
      } else {
        const nf = v => (v == null ? -1 : v);   // Mongo sorts null first
        rows.sort((x, y) => C.nameRank[cols.set[x]] - C.nameRank[cols.set[y]]
          || nf(cols.packet[x]) - nf(cols.packet[y]) || nf(cols.number[x]) - nf(cols.number[y]));
        const start = (Math.min(Math.max(1, page), maxPage) - 1) * perPage;
        pageRows = rows.slice(start, start + perPage);
      }
      return { count, questionArray: await docsFor(C, name, pageRows) };
    }
    const [tossups, bonuses] = await Promise.all([
      table('tossup', C.tossups, Number(p.tossupPagination) || 1),
      table('bonus', C.bonuses, Number(p.bonusPagination) || 1),
    ]);
    return { tossups, bonuses, query: q };
  }

  function spinner(el) { el.innerHTML = '<div class="spin" role="status" aria-label="Loading"></div>'; }
  function failed(el, err) { el.innerHTML = '<p class="err">' + esc(err.message || err) + '</p>'; }

  let toastTimer = null;
  function toast(text) {
    let t = document.querySelector('.toast');
    if (!t) { t = document.createElement('div'); t.className = 'toast'; t.setAttribute('role', 'status'); document.body.appendChild(t); }
    t.textContent = text;
    t.hidden = false;
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => { t.hidden = true; }, 1600);
  }
  function copy(text, note) {
    navigator.clipboard.writeText(text).then(() => toast(note || 'Copied to clipboard'), () => {});
  }

  // ---- text helpers (client/scripts/*, shared/*) --------------------------

  const bonusPartLabel = (b, i) => '[' + ((b.values && b.values[i]) != null ? b.values[i] : 10)
    + ((b.difficultyModifiers && b.difficultyModifiers[i]) || '') + ']';
  const tagOf = q => q.category + ' / ' + q.subcategory + (q.alternate_subcategory ? ' / ' + q.alternate_subcategory : '');

  function stringifyTossup(t, meta) {
    let s = meta ? t.set.name + ' Packet ' + (t.packet && t.packet.number) + '\nQuestion ID: ' + t._id + '\n' : '';
    s += t.number + '. ' + t.question_sanitized + '\nANSWER: ' + t.answer_sanitized + '\n<' + tagOf(t) + '>\n';
    return s;
  }
  function stringifyBonus(b, meta) {
    let s = meta ? b.set.name + ' Packet ' + (b.packet && b.packet.number) + '\nQuestion ID: ' + b._id + '\n' : '';
    s += b.number + '. ' + b.leadin_sanitized + '\n';
    for (let i = 0; i < b.parts.length; i++) {
      s += bonusPartLabel(b, i) + ' ' + b.parts_sanitized[i] + '\nANSWER: ' + b.answers_sanitized[i] + '\n';
    }
    return s + '<' + tagOf(b) + '>\n';
  }

  function downloadAsFile(filename, data) {
    const type = { csv: 'text/csv', json: 'application/json', txt: 'text/plain' }[filename.split('.').pop().toLowerCase()];
    const a = document.createElement('a');
    a.href = URL.createObjectURL(new Blob([data], { type: type + ';charset=utf-8' }));
    a.download = filename;
    document.body.appendChild(a);
    a.click();
    setTimeout(() => { URL.revokeObjectURL(a.href); a.remove(); }, 0);
  }
  function csvField(v) {
    if (v == null) return '';
    const s = String(v);
    return /[",\n\r]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s;
  }
  function toCSV(header, objects) {
    const field = (o, path) => path.split('.').reduce((v, k) => (v == null ? undefined : v[k]), o);
    return header.join(',') + '\n' + objects.map(o => header.map(h => csvField(field(o, h))).join(',')).join('\n') + (objects.length ? '\n' : '');
  }
  const TOSSUP_CSV = ['_id', 'set.name', 'packet.number', 'number', 'question', 'answer_sanitized', 'answer', 'category',
    'subcategory', 'alternate_subcategory', 'difficulty', 'set._id', 'packet._id', 'updatedAt'];
  const BONUS_CSV = ['_id', 'set.name', 'packet.number', 'number', 'leadin', 'parts.0', 'parts.1', 'parts.2',
    'answers_sanitized.0', 'answers_sanitized.1', 'answers_sanitized.2', 'answers.0', 'answers.1', 'answers.2',
    'category', 'subcategory', 'alternate_subcategory', 'difficulty', 'set._id', 'packet._id', 'updatedAt'];
  function downloadText(tossups, bonuses, filename, meta) {
    downloadAsFile(filename, tossups.map(t => stringifyTossup(t, meta) + '\n').join('') + bonuses.map(b => stringifyBonus(b, meta) + '\n').join(''));
  }
  function downloadJSON(tossups, bonuses, filename) {
    downloadAsFile(filename, JSON.stringify({ tossups, bonuses }, null, 4));
  }

  // shared/insert-tokens-into-html.js: put tokens into the formatted string
  // at positions found in its sanitized twin.
  function insertTokensIntoHTML(dirty, clean, tokensToIndices, openingToken) {
    dirty = dirty.replace(/…/g, '...');
    const tti = JSON.parse(JSON.stringify(tokensToIndices));
    const closingToken = openingToken ? Object.keys(tti).find(t => t !== openingToken) : undefined;
    const DOTS = ['·', '⋅', '‧'];
    const result = [];
    let cp = 0, dp = 0, last = 0, open = false;
    while (cp <= clean.length) {
      if (open && openingToken) {
        while (clean.charAt(cp) !== '<' && dirty.charAt(dp) === '<' && dirty.charAt(dp + 1) === '/') {
          result.push(dirty.substring(last, dp), closingToken);
          last = dp;
          while (dirty.charAt(dp) === '<' && clean.charAt(cp) !== '<') {
            while (dirty.charAt(dp) !== '>' && dp < dirty.length - 1) dp++;
            dp++;
          }
          result.push(dirty.substring(last, dp), openingToken);
          last = dp;
        }
      }
      while (dirty.charAt(dp) === '<' && clean.charAt(cp) !== '<') {
        while (dirty.charAt(dp) !== '>' && dp < dirty.length - 1) dp++;
        dp++;
      }
      while (DOTS.includes(dirty.charAt(dp)) && !DOTS.includes(clean.charAt(cp)) && dp < dirty.length - 1) dp++;
      if (clean[cp] === '<') { clean = clean.slice(0, cp) + '〈' + clean.slice(cp + 1); dirty = dirty.slice(0, dp) + '〈' + dirty.slice(dp + 1); }
      if (clean[cp] === '>') { clean = clean.slice(0, cp) + '〉' + clean.slice(cp + 1); dirty = dirty.slice(0, dp) + '〉' + dirty.slice(dp + 1); }
      result.push(dirty.substring(last, dp));
      last = dp;
      for (const [token, indices] of Object.entries(tti)) {
        if (indices[0] === cp) {
          result.push(dirty.substring(last, dp), token);
          indices.shift();
          last = dp;
          open = token === openingToken;
        }
      }
      cp++; dp++;
    }
    result.push(dirty.substring(last, dirty.length));
    return result.join('').replace(/〈/g, '&lt;').replace(/〉/g, '&gt;');
  }

  // client/db/highlight-query.js: highlight in the formatted text where the
  // query's words match its sanitized twin (spans from db_engine.js, so
  // accents and case fold the same way the search did).
  const HL_OPEN = '<span class="text-highlight">';
  function highlightIn(dirty, clean, regexes) {
    if (dirty == null || clean == null || !regexes.length) return dirty;
    const { starts, ends } = E.matchSpans(clean, regexes);
    if (!starts.length) return dirty;
    return insertTokensIntoHTML(dirty, clean, { [HL_OPEN]: starts, '</span>': ends }, HL_OPEN);
  }
  function highlightTossup(t, res, searchType) {
    const h = Object.assign({}, t);
    if (searchType === 'question' || searchType === 'all') h.question = highlightIn(t.question, t.question_sanitized, res);
    if (searchType !== 'question') h.answer = highlightIn(t.answer, t.answer_sanitized, res);
    return h;
  }
  function highlightBonus(b, res, searchType) {
    const h = Object.assign({}, b, { parts: b.parts.slice(), answers: b.answers.slice() });
    if (searchType === 'question' || searchType === 'all') {
      h.leadin = highlightIn(b.leadin, b.leadin_sanitized, res);
      for (let i = 0; i < h.parts.length; i++) h.parts[i] = highlightIn(b.parts[i], b.parts_sanitized[i], res);
    }
    if (searchType !== 'question') {
      for (let i = 0; i < h.answers.length; i++) h.answers[i] = highlightIn(b.answers[i], b.answers_sanitized[i], res);
    }
    return h;
  }

  // ---- question cards (TossupCard.jsx / BonusCard.jsx / QuestionCard.jsx) --

  function cardHeader(q) {
    return q.set.name + ' | ' + q.category + ' | ' + q.subcategory
      + (q.alternate_subcategory ? ' | ' + q.alternate_subcategory : '') + ' | ' + q.difficulty;
  }
  function questionCard(type, q, bodyHtml, hideFooter) {
    const card = document.createElement('div');
    card.className = 'card' + (hideFooter ? ' nofoot' : '');
    const link = DB + type + '/?_id=' + encodeURIComponent(q._id);
    card.innerHTML = '<div class="chd"><b class="cp" title="Copy">' + esc(cardHeader(q)) + '</b>'
      + '<span class="right"><b class="col" title="Collapse">Packet ' + esc(q.packet ? q.packet.number : '') + '</b></span></div>'
      + '<div class="cbody">' + bodyHtml + '</div>'
      + '<div class="cfoot"><span>' + (q.packet && q.packet.name ? 'Packet ' + esc(q.packet.name) : '&nbsp;') + '</span>'
      + '<a href="' + link + '">Link to ' + type + '</a></div>';
    card.querySelector('.cp').addEventListener('click', () =>
      copy(type === 'tossup' ? stringifyTossup(q) : stringifyBonus(q)));
    card.querySelector('.col').addEventListener('click', () => card.classList.toggle('closed'));
    return card;
  }
  const boldNumber = text => (text || '').substring(0, 3) === '<b>';
  function tossupCard(t, h, opts) {
    const body = '<span' + (boldNumber(t.question) ? ' style="font-weight:600"' : '') + '>' + esc(t.number) + '. </span>'
      + '<span>' + h.question + '</span><hr><div><b>ANSWER:</b> <span>' + (opts.hideAnswerlines ? '' : h.answer) + '</span></div>';
    return questionCard('tossup', t, body, opts.hideFooters);
  }
  function bonusCard(b, h, opts) {
    let body = '<span' + (boldNumber(b.leadin) ? ' style="font-weight:600"' : '') + '>' + esc(b.number) + '. </span>'
      + '<span>' + h.leadin + '</span>';
    for (let i = 0; i < b.parts.length; i++) {
      body += '<hr><p>' + bonusPartLabel(b, i) + ' <span>' + h.parts[i] + '</span></p>'
        + '<b>ANSWER: </b><span>' + (opts.hideAnswerlines ? '' : h.answers[i]) + '</span>';
    }
    return questionCard('bonus', b, body, opts.hideFooters);
  }

  // tossup-to-html.js / bonus-to-html.js: the plain packet layout
  function tossupHTML(t) {
    return '<div class="q"><span>' + esc(t.number) + '. ' + t.question + '</span><br><span>ANSWER: ' + t.answer
      + '</span><br><span class="tag">' + esc('<' + tagOf(t) + '>') + '</span>';
  }
  function bonusHTML(b) {
    let s = '<div class="q"><span>' + esc(b.number) + '. ' + b.leadin + '</span><br>';
    for (let i = 0; i < b.parts.length; i++) {
      s += '<span>' + bonusPartLabel(b, i) + ' ' + b.parts[i] + '</span><br><span>ANSWER: ' + b.answers[i] + '</span><br>';
    }
    return s + '<span class="tag">' + esc('<' + tagOf(b) + '>') + '</span>';
  }

  // ---- shared controls ----------------------------------------------------

  // DifficultyDropdown.jsx: a checklist under a button.
  function difficultyDropdown(host, picked, onChange) {
    const sel = new Set(picked || []);
    host.className = 'dd';
    host.innerHTML = '<button type="button" class="btn" aria-haspopup="true" aria-expanded="false"></button>'
      + '<div class="ddmenu" hidden>' + DIFFICULTIES.map(([v, label]) =>
        '<label><input type="checkbox" value="' + v + '"' + (sel.has(v) ? ' checked' : '') + '>' + v + ': ' + esc(label) + '</label>').join('') + '</div>';
    const btn = host.querySelector('button'), menu = host.querySelector('.ddmenu');
    const label = () => {
      const v = [...sel].sort((a, b) => a - b);
      btn.textContent = v.length ? 'Difficulties: ' + v.join(', ') : 'Difficulties';
    };
    const show = open => { menu.hidden = !open; btn.setAttribute('aria-expanded', String(open)); };
    btn.addEventListener('click', () => show(menu.hidden));
    document.addEventListener('click', e => { if (!host.contains(e.target)) show(false); });
    host.addEventListener('keydown', e => { if (e.key === 'Escape') { show(false); btn.focus(); } });
    menu.addEventListener('change', e => {
      const v = Number(e.target.value);
      if (e.target.checked) sel.add(v); else sel.delete(v);
      label();
      if (onChange) onChange();
    });
    label();
    return {
      get: () => [...sel].sort((a, b) => a - b),
      set: vals => {
        sel.clear();
        for (const v of vals || []) sel.add(v);
        for (const cb of menu.querySelectorAll('input')) cb.checked = sel.has(Number(cb.value));
        label();
      },
    };
  }

  // filter-params.js
  function removeRedundantCategories(p) {
    let { categories, subcategories, alternateSubcategories } = p;
    if (!categories || !subcategories || !alternateSubcategories) return p;
    for (const c of categories) {
      const subs = TAX.subs[c] || [], alts = TAX.alts[c] || [];
      if (subs.every(s => subcategories.includes(s))) subcategories = subcategories.filter(s => !subs.includes(s));
      if (alts.every(a => alternateSubcategories.includes(a))) alternateSubcategories = alternateSubcategories.filter(a => !alts.includes(a));
    }
    return Object.assign({}, p, { subcategories, alternateSubcategories });
  }
  function filterParams(p) {
    p = removeRedundantCategories(p);
    return Object.fromEntries(Object.entries(p).filter(([k, v]) => {
      if (v === '' || v === null || v === undefined || v === false) return false;
      if (Array.isArray(v) && v.length === 0) return false;
      if (Array.isArray(v) && k === 'difficulties' && v.length === DIFFICULTIES.length) return false;
      if ((k === 'questionType' || k === 'searchType') && v === 'all') return false;
      return true;
    }));
  }

  // The category picker: the reader's qbreader modal (filled = on). A
  // category turns on whole; switching off its subcategories or alternate
  // subcategories narrows it; switching off its last subcategory drops it.
  const CAT_KEY = { 'Literature': 'k-lit', 'History': 'k-hist', 'Science': 'k-sci', 'Fine Arts': 'k-arts' };
  function categoryPicker(button, onChange) {
    const st = { cats: new Set(), subsOff: new Set(), altsOff: new Set() };
    const catSubs = c => (TAX.subs[c].length > 1 ? TAX.subs[c] : []);
    const catAlts = c => TAX.alts[c] || [];
    const modal = document.createElement('div');
    modal.className = 'cmodal';
    modal.hidden = true;
    modal.setAttribute('role', 'dialog');
    modal.setAttribute('aria-modal', 'true');
    modal.setAttribute('aria-labelledby', 'cattitle');
    modal.innerHTML = '<div class="cbox"><div class="chead"><h2 id="cattitle">Select Categories</h2>'
      + '<button type="button" class="tog" data-act="all">Toggle all</button>'
      + '<button type="button" class="x" data-act="close" aria-label="Close">&times;</button></div>'
      + '<div class="ccols"><div><h3>Category</h3><div class="c-cat"></div></div>'
      + '<div><h3>Subcategory</h3><div class="c-sub"></div></div>'
      + '<div><h3>Alternate Subcategory</h3><div class="c-alt"></div></div></div></div>';
    document.body.appendChild(modal);

    function setCat(c, on) {
      if (on) st.cats.add(c); else st.cats.delete(c);
      for (const s of TAX.subs[c]) st.subsOff.delete(s);
      for (const a of catAlts(c)) st.altsOff.delete(a);
    }
    function render() {
      const k = c => CAT_KEY[c] || 'k-other';
      const btn = (kind, v, c, on) => '<button type="button" class="cb ' + k(c) + '" data-k="' + kind + '" data-v="' + esc(v)
        + '" data-c="' + esc(c) + '" aria-pressed="' + on + '">' + esc(v) + '</button>';
      let subs = '', alts = '';
      for (const c of CATS) {
        if (!st.cats.has(c)) continue;
        for (const s of catSubs(c)) subs += btn('sub', s, c, !st.subsOff.has(s));
        for (const a of catAlts(c)) alts += btn('alt', a, c, !st.altsOff.has(a));
      }
      modal.querySelector('.c-cat').innerHTML = CATS.map(c => btn('cat', c, c, st.cats.has(c))).join('');
      modal.querySelector('.c-sub').innerHTML = subs || (st.cats.size ? '' : '<p class="chint">Pick a category.</p>');
      modal.querySelector('.c-alt').innerHTML = alts;
      button.textContent = st.cats.size ? 'Categories (' + st.cats.size + ')' : 'Categories';
    }
    function open(on) {
      modal.hidden = !on;
      if (on) { render(); modal.querySelector('[data-act="close"]').focus(); } else button.focus();
    }
    button.addEventListener('click', () => open(true));
    modal.addEventListener('keydown', e => { if (e.key === 'Escape') open(false); });
    modal.addEventListener('click', e => {
      if (e.target === modal || e.target.closest('[data-act="close"]')) { open(false); return; }
      if (e.target.closest('[data-act="all"]')) {
        const all = CATS.every(c => st.cats.has(c));
        for (const c of CATS) setCat(c, !all);
      } else {
        const b = e.target.closest('[data-k]');
        if (!b) return;
        const { k: kind, v, c } = b.dataset;
        if (kind === 'cat') setCat(v, !st.cats.has(v));
        else if (kind === 'sub') {
          if (st.subsOff.has(v)) st.subsOff.delete(v); else st.subsOff.add(v);
          if (catSubs(c).every(s => st.subsOff.has(s))) setCat(c, false);
        } else if (kind === 'alt') {
          if (st.altsOff.has(v)) st.altsOff.delete(v); else st.altsOff.add(v);
        }
      }
      render();
      if (onChange) onChange();
    });

    return {
      // CategoryManager.export(): every picked category with its switched-on
      // subcategories and alternate subcategories.
      export() {
        const cats = CATS.filter(c => st.cats.has(c));
        return {
          categories: cats,
          subcategories: cats.flatMap(c => TAX.subs[c].filter(s => !st.subsOff.has(s))),
          alternateSubcategories: cats.flatMap(c => catAlts(c).filter(a => !st.altsOff.has(a))),
        };
      },
      // CategoryManager.import(): a listed subcategory or alternate
      // subcategory implies its category and narrows it to those listed.
      import({ categories = [], subcategories = [], alternateSubcategories = [] }) {
        st.cats.clear(); st.subsOff.clear(); st.altsOff.clear();
        for (const c of categories) if (TAX.subs[c]) st.cats.add(c);
        for (const s of subcategories) if (SUB_CAT[s]) st.cats.add(SUB_CAT[s]);
        for (const a of alternateSubcategories) if (ALT_CAT[a]) st.cats.add(ALT_CAT[a]);
        for (const c of st.cats) {
          const listedSubs = TAX.subs[c].filter(s => subcategories.includes(s));
          if (listedSubs.length) for (const s of TAX.subs[c]) if (!listedSubs.includes(s)) st.subsOff.add(s);
          const listedAlts = catAlts(c).filter(a => alternateSubcategories.includes(a));
          if (listedAlts.length) for (const a of catAlts(c)) if (!listedAlts.includes(a)) st.altsOff.add(a);
        }
        render();
      },
    };
  }

  function sortableTable(table, numeric, isSortable) {
    const ths = [...table.tHead.rows[0].cells];
    let col = -1, dir = 1;
    ths.forEach((th, i) => th.addEventListener('click', () => {
      if (!isSortable(i)) return;
      dir = col === i ? -dir : 1;
      col = i;
      const val = r => r.cells[i].textContent;
      const rows = [...table.tBodies[0].rows].sort((a, b) => {
        const x = val(a), y = val(b);
        return dir * (numeric[i] ? (Number(x) || 0) - (Number(y) || 0) : x.localeCompare(y));
      });
      for (const r of rows) table.tBodies[0].appendChild(r);
      ths.forEach((h, j) => {
        h.setAttribute('aria-sort', j === col ? (dir > 0 ? 'ascending' : 'descending') : 'none');
        const ind = h.querySelector('.ind');
        if (ind) ind.textContent = j === col ? (dir > 0 ? ' ▲' : ' ▼') : '';
      });
    }));
  }

  // ---- search (client/db/index.jsx) ---------------------------------------

  function searchView(app) {
    const shiftLength = document.documentElement.dataset.layout === 'mobile' ? 5 : 10;
    app.innerHTML = `
<form id="qform" autocomplete="off">
  <div class="qwarn" role="note"><svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M10.3 3.9L1.8 18a2 2 0 0 0 1.7 3h17a2 2 0 0 0 1.7-3L13.7 3.9a2 2 0 0 0-3.4 0z"/><path d="M12 9v4"/><path d="M12 17h.01"/></svg><span><b>Warning:</b> Search matches whole words only.</span></div>
  <div class="qrow">
    <input class="inp" id="query" type="text" placeholder="Query" aria-label="Query">
    <button class="btn primary" type="submit">Search</button>
    <button class="btn" type="button" id="randomize">Random</button>
  </div>
  <div class="frow">
    <div id="diffs"></div>
    <input class="inp" id="max-return-length" type="number" min="1" placeholder="# to Display" aria-label="Number to display">
    <div class="span2">
      <input class="inp" id="set-name" type="text" list="set-list" placeholder="Set Name" aria-label="Set name">
      <datalist id="set-list"></datalist>
      <button class="btn" type="button" id="cats">Categories</button>
    </div>
  </div>
  <div class="frow">
    <select class="sel" id="search-type" aria-label="Search in">
      <option value="all">All text</option><option value="question">Question</option>
      <option value="answer">Answer</option><option value="exactAnswer">Exact answer</option>
    </select>
    <select class="sel" id="question-type" aria-label="Question type">
      <option value="all">All questions</option><option value="tossup">Tossups</option><option value="bonus">Bonuses</option>
    </select>
    <input class="inp" id="min-year" type="number" placeholder="Min Year" aria-label="Min year">
    <input class="inp" id="max-year" type="number" placeholder="Max Year" aria-label="Max year">
  </div>
  <div class="opts">
    <div class="switches">
      <label class="sw"><input type="checkbox" id="ignore-word-order"><span>Ignore word order</span></label>
      <label class="sw"><input type="checkbox" id="powermark-only"><span>Powermarked tossups only</span></label>
      <label class="sw"><input type="checkbox" id="hide-answerlines"><span>Hide answerlines</span></label>
      <label class="sw"><input type="checkbox" id="hide-footers"><span>Hide card footers</span></label>
    </div>
    <div class="dl"><b>Download this page:</b><button type="button" id="dl-txt">TXT</button><button type="button" id="dl-csv">CSV</button><button type="button" id="dl-json">JSON</button></div>
  </div>
</form>
<div id="status"></div>
<div id="results" hidden>
  <h2 class="rhead" id="tossups">Tossups</h2><div id="t-meta"></div><div id="t-cards"></div><div id="t-pg"></div>
  <h2 class="rhead" id="bonuses" style="margin-top:2.5rem">Bonuses</h2><div id="b-meta"></div><div id="b-cards"></div><div id="b-pg"></div>
</div>`;

    const diffs = difficultyDropdown($('diffs'));
    const cats = categoryPicker($('cats'));
    const sw = id => $(id);

    let res = null;               // last response + how it was asked
    let tPage = 1, bPage = 1;

    function readForm(randomize) {
      return Object.assign({ q: $('query').value }, cats.export(), {
        difficulties: diffs.get(),
        maxReturnLength: $('max-return-length').value,
        questionType: $('question-type').value,
        randomize,
        powermarkOnly: sw('powermark-only').checked,
        ignoreWordOrder: sw('ignore-word-order').checked,
        searchType: $('search-type').value,
        setName: $('set-name').value,
        tossupPagination: tPage === 1 ? '' : tPage,
        bonusPagination: bPage === 1 ? '' : bPage,
        minYear: $('min-year').value,
        maxYear: $('max-year').value,
      });
    }

    function fillForm(p) {
      const list = k => (p.get(k) ? p.get(k).split(',') : []);
      $('query').value = p.get('q') || p.get('queryString') || '';
      $('max-return-length').value = p.get('maxReturnLength') || '';
      $('set-name').value = p.get('setName') || '';
      $('search-type').value = p.get('searchType') || 'all';
      $('question-type').value = p.get('questionType') || 'all';
      $('min-year').value = p.get('minYear') || '';
      $('max-year').value = p.get('maxYear') || '';
      for (const [id, key] of [['ignore-word-order', 'ignoreWordOrder'], ['powermark-only', 'powermarkOnly']]) {
        sw(id).checked = p.get(key) === 'true';
      }
      diffs.set(list('difficulties').map(Number).filter(d => d >= 0 && d <= 10));
      cats.import({ categories: list('categories'), subcategories: list('subcategories'), alternateSubcategories: list('alternateSubcategories') });
      tPage = Math.max(1, parseInt(p.get('tossupPagination'), 10) || 1);
      bPage = Math.max(1, parseInt(p.get('bonusPagination'), 10) || 1);
    }

    function opts() { return { hideAnswerlines: sw('hide-answerlines').checked, hideFooters: sw('hide-footers').checked }; }

    function pagination(host, type, page, count, perPage, randomize) {
      const maxPage = Math.floor(MAX_QUERY_RETURN_LENGTH / perPage);
      const length = randomize ? 1 : Math.min(Math.ceil(count / perPage), maxPage);
      if (length <= 1) { host.innerHTML = ''; return; }
      const shift = shiftLength * Math.floor((page - 1) / shiftLength);
      const btn = (to, label, aria, on) => '<button type="button" data-to="' + to + '"' + (aria ? ' aria-label="' + aria + '"' : '')
        + (on ? ' class="on" aria-current="page"' : '') + '>' + label + '</button>';
      let h = btn(1, '&laquo;', 'First') + btn(Math.max(1, page - 1), '&lsaquo;', 'Previous');
      for (let i = shift + 1; i <= Math.min(shift + shiftLength, length); i++) h += btn(i, i, '', i === page);
      h += btn(Math.min(length, page + 1), '&rsaquo;', 'Next') + btn(length, '&raquo;', 'Last');
      host.innerHTML = '<nav class="pg" aria-label="' + type + ' pages">' + h + '</nav>';
      host.querySelector('nav').addEventListener('click', e => {
        const b = e.target.closest('[data-to]');
        if (!b) return;
        if (type === 'tossup') tPage = Number(b.dataset.to); else bPage = Number(b.dataset.to);
        run(false, true).then(() => $(type === 'tossup' ? 'tossups' : 'bonuses').scrollIntoView({ behavior: 'smooth' }));
      });
    }

    function renderResults() {
      if (!res) return;
      const { data, regexes, searchType, perPage, randomize, seconds } = res;
      $('results').hidden = false;
      const o = opts();
      for (const [type, key, other] of [['tossup', 't', 'bonuses'], ['bonus', 'b', 'tossups']]) {
        const block = type === 'tossup' ? data.tossups : data.bonuses;
        const arr = block.questionArray;
        const meta = $(key + '-meta');
        meta.innerHTML = block.count > 0
          ? '<div class="rmeta"><span>Showing ' + arr.length.toLocaleString() + ' of ' + block.count.toLocaleString()
            + ' results (' + seconds + ' seconds)</span><a href="#' + other + '">Jump to ' + other + '</a></div>'
          : '<p class="none">No ' + (type === 'tossup' ? 'tossups' : 'bonuses') + ' found</p>';
        const frag = document.createDocumentFragment();
        for (const q of arr) {
          frag.appendChild(type === 'tossup'
            ? tossupCard(q, regexes.length ? highlightTossup(q, regexes, searchType) : q, o)
            : bonusCard(q, regexes.length ? highlightBonus(q, regexes, searchType) : q, o));
        }
        const cardsEl = $(key + '-cards');
        cardsEl.innerHTML = '';
        cardsEl.appendChild(frag);
        pagination($(key + '-pg'), type, type === 'tossup' ? tPage : bPage, block.count, perPage, randomize);
      }
    }
    sw('hide-answerlines').addEventListener('change', renderResults);
    sw('hide-footers').addEventListener('change', renderResults);

    let seq = 0;
    async function run(randomize, paginationUpdate, fromHistory) {
      const started = performance.now();
      if (randomize || !paginationUpdate) { if (!fromHistory) { tPage = 1; bPage = 1; } }
      const raw = readForm(randomize);
      const params = filterParams(raw);
      const qs = new URLSearchParams(params);
      const mine = ++seq;
      spinner($('status'));
      try {
        const data = await runQuery(raw);
        if (mine !== seq) return;
        $('status').innerHTML = '';
        res = {
          data, regexes: E.highlightRegexes(data.query), searchType: raw.searchType, randomize,
          perPage: Math.max(1, Number(raw.maxReturnLength) || 25),
          seconds: ((performance.now() - started) / 1000).toFixed(2),
        };
        if (!fromHistory) history.pushState({ db: 1 }, '', '?' + qs);
        renderResults();
      } catch (e) {
        if (mine !== seq) return;
        failed($('status'), e);
      }
    }

    $('qform').addEventListener('submit', e => { e.preventDefault(); run(false, false); });
    $('randomize').addEventListener('click', () => run(true, false));
    $('dl-txt').addEventListener('click', () => res && downloadText(res.data.tossups.questionArray, res.data.bonuses.questionArray, 'data.txt', true));
    $('dl-csv').addEventListener('click', () => {
      if (!res) return;
      downloadAsFile('tossups.csv', toCSV(TOSSUP_CSV, res.data.tossups.questionArray));
      downloadAsFile('bonuses.csv', toCSV(BONUS_CSV, res.data.bonuses.questionArray));
    });
    $('dl-json').addEventListener('click', () => res && downloadJSON(res.data.tossups.questionArray, res.data.bonuses.questionArray, 'data.json'));
    document.addEventListener('click', e => {
      const a = e.target.closest('.rmeta a');
      if (!a) return;
      e.preventDefault();
      $(a.getAttribute('href').slice(1)).scrollIntoView({ behavior: 'smooth' });
    });

    function fromUrl() {
      const p = new URLSearchParams(location.search);
      fillForm(p);
      if (location.search) run(p.get('randomize') === 'true', true, true);
      else { res = null; $('results').hidden = true; $('status').innerHTML = ''; }
    }
    window.addEventListener('popstate', fromUrl);
    fromUrl();

    catalog().then(C => {
      $('set-list').innerHTML = C.sets.map(s => '<option value="' + esc(s.name) + '">').join('');
    }).catch(e => { if (!res) failed($('status'), e); });
  }

  // ---- set list / set / packet ---------------------------------------------

  async function setListView(app) {
    app.innerHTML = `
<div class="bar"><input class="inp" id="set-name-search" type="search" placeholder="e.g. 2024 ACF" aria-label="Search set names" style="max-width:420px"></div>
<div class="twrap"><table class="t" id="sets"><thead><tr>
  <th class="sort" aria-sort="none">Set Name<span class="ind"></span></th>
  <th class="sort n" aria-sort="none">Difficulty<span class="ind"></span></th>
  <th class="sort" aria-sort="none">Standard<span class="ind"></span></th>
  <th class="sort n" aria-sort="none"># of Packets<span class="ind"></span></th>
  <th class="sort n" aria-sort="none"># of Tossups<span class="ind"></span></th>
  <th class="sort n" aria-sort="none"># of Bonuses<span class="ind"></span></th>
</tr></thead><tbody></tbody></table></div><div id="status"></div>`;
    const input = $('set-name-search');
    input.value = new URLSearchParams(location.search).get('q') || '';
    const applyFilter = () => {
      const tokens = input.value.trim().toLowerCase().split(/\s+/).filter(Boolean);
      for (const row of $('sets').tBodies[0].rows) {
        row.hidden = !tokens.every(t => row.dataset.setName.toLowerCase().includes(t));
      }
    };
    input.addEventListener('input', () => {
      applyFilter();
      const url = new URL(location.href), v = input.value.trim().replace(/\s+/g, ' ');
      if (v) url.searchParams.set('q', v); else url.searchParams.delete('q');
      history.replaceState(null, '', url);
    });
    sortableTable($('sets'), [false, true, false, true, true, true], () => true);
    spinner($('status'));
    try {
      const sets = await setList();
      $('status').innerHTML = '';
      const body = $('sets').tBodies[0];
      body.innerHTML = sets.map(s => '<tr data-set-name="' + esc(s.setName) + '"><td><a href="' + DB + 'set/?_id='
        + encodeURIComponent(s._id) + '">' + esc(s.setName) + '</a></td><td class="n">' + esc(s.difficulty)
        + '</td><td>' + (s.standard ? 'Yes' : 'No') + '</td><td class="n">' + s.packetsCount + '</td><td class="n">'
        + s.tossupsCount + '</td><td class="n">' + s.bonusesCount + '</td></tr>').join('');
      applyFilter();
    } catch (e) { failed($('status'), e); }
  }

  async function setView(app) {
    const setId = new URLSearchParams(location.search).get('_id') || '';
    app.innerHTML = `<div class="bar"><b id="set-name"></b><a href="${DB}set-list/">Back to all sets</a></div>
<div class="twrap"><table class="t"><thead><tr><th class="n">#</th><th>Packet Name</th><th class="n"># of Tossups</th><th class="n"># of Bonuses</th></tr></thead><tbody id="packets"></tbody></table></div><div id="status"></div>`;
    spinner($('status'));
    try {
      const { packetList: packets, setName } = await packetList(setId);
      $('status').innerHTML = packets.length ? '' : '<p class="none">Set not found</p>';
      $('set-name').textContent = setName || '';
      if (setName) document.title = setName + ' — Library of Stock';
      $('packets').innerHTML = packets.map(p => '<tr><td class="n">' + esc(p.packetNumber) + '</td><td><a href="' + DB + 'packet/?_id='
        + encodeURIComponent(p._id) + '">' + esc(p.packetName) + '</a></td><td class="n">' + p.tossupCount + '</td><td class="n">'
        + p.bonusCount + '</td></tr>').join('');
    } catch (e) { failed($('status'), e); }
  }

  async function packetView(app) {
    const _id = new URLSearchParams(location.search).get('_id') || '';
    app.innerHTML = `<div class="bar"><div>Packet <span id="packet-number"></span> (<span id="packet-name"></span>) of <a id="set-name"></a></div><a href="${DB}set-list/">Back to all sets</a></div>
<p style="margin-bottom:1rem"><b>Download packet:</b><button class="linkbtn" id="dl-txt">TXT</button><button class="linkbtn" id="dl-json">JSON</button></p>
<div id="questions"></div><div id="status"></div>`;
    spinner($('status'));
    try {
      const data = await packetById(_id);
      if (!data || !data.packet) { $('status').innerHTML = '<p class="none">Packet not found</p>'; return; }
      $('status').innerHTML = '';
      const { tossups, bonuses, packet } = data;
      $('packet-number').textContent = packet.number;
      $('packet-name').textContent = packet.name;
      $('set-name').textContent = packet.set.name;
      $('set-name').href = DB + 'set/?_id=' + encodeURIComponent(packet.set._id);
      document.title = packet.set.name + ' — Packet ' + packet.number;
      const link = (type, id) => ' <a href="' + DB + type + '/?_id=' + encodeURIComponent(id) + '">Link to ' + type + '</a></div><hr class="qsep">';
      $('questions').innerHTML = tossups.map(t => tossupHTML(t) + link('tossup', t._id)).join('')
        + bonuses.map(b => bonusHTML(b) + link('bonus', b._id)).join('');
      $('dl-txt').addEventListener('click', () => downloadText(tossups, bonuses, packet.name + '.txt', false));
      $('dl-json').addEventListener('click', () => downloadJSON(tossups, bonuses, packet.name + '.json'));
    } catch (e) { failed($('status'), e); }
  }

  // ---- one question (client/db/tossup, client/db/bonus) --------------------

  async function questionView(app, type) {
    const _id = new URLSearchParams(location.search).get('_id') || '';
    app.innerHTML = `<div class="bar"><div><div><b>Packet:</b> <a id="packet-link"><span id="packet-number"></span> (<span id="packet-name"></span>)</a></div>
<div><b>Set:</b> <a id="set-name"></a></div></div><a href="${DB}set-list/">Back to all sets</a></div><hr class="qsep">
<div id="question"></div><div id="status"></div><hr class="qsep">
<div class="meta" id="metadata" hidden><b>Question ID:</b> <span id="qid"></span> <button class="linkbtn" id="copy-link">Copy link</button><br>
<b>Difficulty:</b> <span id="difficulty"></span><br><b>Standard:</b> <span id="standard"></span><br>
<b>Date Created:</b> <span id="time-created"></span><br><b>Last Modified:</b> <span id="last-modified"></span></div>`;
    spinner($('status'));
    try {
      const q = await questionById(type, _id);
      if (!q) { $('status').innerHTML = '<p class="none">Question not found</p>'; return; }
      $('status').innerHTML = '';
      if (q.packet) {
        $('packet-link').href = DB + 'packet/?_id=' + encodeURIComponent(q.packet._id);
        $('packet-number').textContent = q.packet.number;
        $('packet-name').textContent = q.packet.name || '';
      }
      $('set-name').href = DB + 'set/?_id=' + encodeURIComponent(q.set._id);
      $('set-name').textContent = q.set.name;
      document.title = q.set.name + ' — ' + (type === 'tossup' ? 'Tossup' : 'Bonus') + ' ' + q.number;
      $('question').innerHTML = (type === 'tossup' ? tossupHTML(q) : bonusHTML(q)) + '</div>';
      $('qid').textContent = q._id;
      $('difficulty').textContent = q.difficulty;
      $('standard').textContent = q.set.standard == null ? '' : String(q.set.standard);
      // mongo-id-to-date.js: an ObjectId starts with its creation time
      $('time-created').textContent = /^[0-9a-f]{24}$/i.test(q._id) ? new Date(parseInt(q._id.slice(0, 8), 16) * 1000).toLocaleString() : '';
      $('last-modified').textContent = q.updatedAt ? new Date(q.updatedAt).toLocaleString() : '';
      $('copy-link').addEventListener('click', () => copy(location.href.split('#')[0], 'Link copied'));
      $('metadata').hidden = false;
    } catch (e) { failed($('status'), e); }
  }

  // ---- frequency lists (client/db/frequency-list) --------------------------

  const slug = s => s.toLowerCase().replace(/\s+/g, '-');
  const ALL_NAMES = [...CATS, ...Object.keys(SUB_CAT), ...Object.keys(ALT_CAT)];

  function frequencyIndexView(app) {
    const li = (name, extra) => '<li><a href="subcategory/?' + slug(name) + (extra || '') + '">' + esc(name) + '</a></li>';
    const row = (names, extra) => '<ul>' + names.map(n => li(n, extra)).join('') + '</ul>';
    const head = c => '<h2><a href="subcategory/?' + slug(c) + '&category=true">' + esc(c) + '</a></h2>';
    let h = '';
    for (const c of ['Literature', 'History', 'Science', 'Fine Arts']) {
      h += head(c) + row(TAX.subs[c]) + (TAX.alts[c] ? row(TAX.alts[c], '&alternate=true') : '') + '<hr>';
    }
    h += '<h2>RMPSS</h2>' + row(['Religion', 'Mythology', 'Philosophy', 'Social Science']) + row(TAX.alts['Social Science'], '&alternate=true') + '<hr>';
    h += '<h2>Other</h2>' + row(TAX.subs['Pop Culture']) + row(['Geography', 'Current Events', 'Other Academic']);
    app.innerHTML = '<div class="fcats">' + h + '</div>';
  }

  // get-frequency-list.js over the published rows: count each answer among
  // the rows the filters keep; most frequent first, ties by normalized
  // answer (the answers are stored in that order).
  function frequencyList(data, s) {
    const diffs = new Set(s.difficulties);
    const min = s.minYear === '' ? null : Number(s.minYear), max = s.maxYear === '' ? null : Number(s.maxYear);
    const wantBonus = s.questionType === 'bonus' ? 1 : s.questionType === 'tossup' ? 0 : null;
    const counts = new Int32Array(data.answers.length);
    for (let i = 0; i < data.a.length; i++) {
      if (diffs.size && !diffs.has(data.d[i])) continue;
      if (wantBonus !== null && data.b[i] !== wantBonus) continue;
      const y = data.y[i];
      if ((min !== null && !(y >= min)) || (max !== null && !(y <= max))) continue;
      counts[data.a[i]]++;
    }
    const idx = [];
    for (let i = 0; i < counts.length; i++) if (counts[i]) idx.push(i);
    idx.sort((x, y) => counts[y] - counts[x] || x - y);
    return idx.slice(0, s.limit).map(i => ({ answer: data.answers[i], count: counts[i] }));
  }

  function frequencyView(app) {
    const params = new URLSearchParams(location.search);
    const isAlternate = params.get('alternate') === 'true';
    const isCategory = params.get('category') === 'true';
    const key = params.keys().next().value || '';
    const name = ALL_NAMES.find(n => slug(n) === key)
      || key.split('-').map(w => w.charAt(0).toUpperCase() + w.slice(1)).join(' ');
    const kind = isCategory ? 'category' : isAlternate ? 'alternate' : 'subcategory';
    document.title = name + ' — Frequency list';
    app.innerHTML = `<div class="bar"><b>${esc(name)}</b><a href="../">Back to all frequency lists</a></div>
<p style="margin-bottom:.8rem"><b>Download this page:</b><button class="linkbtn" id="dl-txt">TXT</button><button class="linkbtn" id="dl-csv">CSV</button></p>
<form class="fform" id="fform" onsubmit="return false">
  <div id="diffs"></div>
  <select class="sel" id="limit" aria-label="Limit">${[25, 50, 100, 200, 500, 1000].map(n => '<option value="' + n + '"' + (n === 50 ? ' selected' : '') + '>' + n + '</option>').join('')}</select>
  <select class="sel" id="question-type" aria-label="Question type"><option value="tossup">Tossups only</option><option value="bonus">Bonuses only</option><option value="all" selected>All questions</option></select>
  <input class="inp" id="min-year" type="number" placeholder="Min Year" aria-label="Min year">
  <input class="inp" id="max-year" type="number" placeholder="Max Year" aria-label="Max year">
</form>
<div class="twrap"><table class="t"><thead><tr><th class="n">#</th><th>Answer</th><th class="n">Frequency</th></tr></thead><tbody id="frequency-list"></tbody></table></div><div id="status"></div>`;

    let current = [], seq = 0;
    const diffs = difficultyDropdown($('diffs'), [], () => update());
    const filename = ext => key + '-' + $('question-type').value + '-frequency-list.' + ext;
    function state() {
      return {
        difficulties: diffs.get(), limit: Number($('limit').value), questionType: $('question-type').value,
        minYear: $('min-year').value, maxYear: $('max-year').value,
      };
    }
    function searchUrl(answer, s) {
      const p = { q: answer, searchType: 'exactAnswer', questionType: s.questionType, difficulties: s.difficulties };
      p[isCategory ? 'categories' : isAlternate ? 'alternateSubcategories' : 'subcategories'] = [name];
      if (!isCategory) p.categories = [isAlternate ? ALT_CAT[name] : SUB_CAT[name]];
      const f = filterParams(p);
      if (s.minYear) f.minYear = s.minYear;
      if (s.maxYear) f.maxYear = s.maxYear;
      return DB + '?' + new URLSearchParams(f);
    }
    async function update() {
      const s = state(), mine = ++seq;
      $('frequency-list').innerHTML = '';
      current = [];
      spinner($('status'));
      try {
        const data = await memo('freq', () => file('dbfreq/' + kind + '/' + slug(name) + '.json'));
        if (mine !== seq) return;
        current = data ? frequencyList(data, s) : [];
        $('status').innerHTML = current.length ? '' : '<p class="none">No answers found</p>';
        $('frequency-list').innerHTML = current.map((e, i) => '<tr><td class="n">' + (i + 1) + '</td><td><a class="fans" href="'
          + esc(searchUrl(e.answer, s)) + '">' + esc(e.answer) + '</a></td><td class="n">' + e.count + '</td></tr>').join('');
      } catch (e) { if (mine === seq) failed($('status'), e); }
    }
    for (const id of ['limit', 'question-type', 'min-year', 'max-year']) $(id).addEventListener('change', update);
    $('dl-txt').addEventListener('click', () => current.length
      && downloadAsFile(filename('txt'), current.map((e, i) => (i + 1) + '. ' + e.answer + ' (' + e.count + ')\n').join('')));
    $('dl-csv').addEventListener('click', () => current.length
      && downloadAsFile(filename('csv'), 'rank,answer,frequency\n' + current.map((e, i) => (i + 1) + ',' + csvField(e.answer) + ',' + e.count + '\n').join('')));
    update();
  }

  // ---- boot ------------------------------------------------------------------

  const app = $('app');
  const views = {
    'search': searchView, 'set-list': setListView, 'set': setView, 'packet': packetView,
    'tossup': a => questionView(a, 'tossup'), 'bonus': a => questionView(a, 'bonus'),
    'frequency-list': frequencyIndexView, 'frequency': frequencyView,
  };
  (views[VIEW] || searchView)(app);
})();
