/* db_engine.js — word matching for the database pages, over the static
   index staged by lib/mirror/db_index.py (see that file for the format).

   fold/words/answerKey/shardOf repeat db_index.py's rules exactly (tests/
   db_pages checks both on the same text). Pure functions; the page (db.js)
   does the fetching and hands match() a word -> entry loader. Loads in the
   browser (window.DBEngine) and in Node (module.exports). */
(function (root) {
  'use strict';

  const FOLD_CACHE = new Map();
  const ASCII = /^[\x00-\x7f]*$/;
  const WORD = /[\p{L}\p{N}]+/gu;

  function foldChar(c) {
    let out = FOLD_CACHE.get(c);
    if (out !== undefined) return out;
    out = '';
    for (const ch of c.normalize('NFD').replace(/[̀-ͯ]/g, '')) {
      const cp = ch.codePointAt(0);
      if (cp >= 0x2010 && cp <= 0x2015) out += '-';
      else if ((cp >= 0x2018 && cp <= 0x201b) || (cp >= 0x2032 && cp <= 0x2037)) out += "'";
      else if (cp >= 0x201c && cp <= 0x201f) out += '"';
      else if (cp === 0x2026) out += '...';
      else if (cp === 0xb7 || cp === 0x22c5 || cp === 0x2027) { /* dropped */ }
      else out += ch.toLowerCase().replace(/ł/g, 'l').replace(/ø/g, 'o').replace(/ς/g, 'σ');
    }
    FOLD_CACHE.set(c, out);
    return out;
  }

  function fold(text) {
    if (ASCII.test(text)) return text.toLowerCase();
    let s = '';
    for (const c of text) s += foldChar(c);
    return s;
  }

  // fold() plus, for each UTF-16 unit of the result, the index of the
  // original character it came from (to map highlight matches back).
  function foldMap(text) {
    let s = '';
    const map = [];
    for (let i = 0; i < text.length;) {
      const cp = text.codePointAt(i);
      const c = String.fromCodePoint(cp);
      const f = ASCII.test(c) ? c.toLowerCase() : foldChar(c);
      s += f;
      for (let k = 0; k < f.length; k++) map.push(i);
      i += c.length;
    }
    map.push(text.length);
    return { s, map };
  }

  function words(text) { return text ? (fold(text).match(WORD) || []) : []; }

  function answerKey(answer) {
    if (!answer) return null;
    const ws = words(answer.split(/[[(]/)[0]);
    return ws.length ? '=' + ws.join(' ') : null;
  }

  const UTF8 = new TextEncoder();
  function shardOf(word, shards) {
    let h = 0x811c9dc5;
    for (const b of UTF8.encode(word)) h = Math.imul(h ^ b, 0x01000193) >>> 0;
    return h % shards;
  }

  // ---- shard decoding ------------------------------------------------------

  const DECODER = new TextDecoder();
  function parseShard(buffer) {
    const b = new Uint8Array(buffer);
    if (b[0] !== 0x51 || b[1] !== 0x42 || b[2] !== 0x58 || b[3] !== 0x31) throw new Error('not a QBX1 shard');
    let p = 4;
    const rv = () => {
      let x = 0, scale = 1, c;
      do { c = b[p++]; x += (c & 0x7f) * scale; scale *= 128; } while (c & 0x80);
      return x;
    };
    const n = rv();
    const entries = new Map();
    const order = [];
    for (let i = 0; i < n; i++) {
      const len = rv();
      const word = DECODER.decode(b.subarray(p, p + len));
      p += len;
      const lists = [];
      for (let k = 0; k < 4; k++) lists.push({ count: rv(), nbytes: rv(), off: 0 });
      entries.set(word, { bytes: b, lists, decoded: [] });
      order.push(lists);
    }
    for (const lists of order) for (const l of lists) { l.off = p; p += l.nbytes; }
    return entries;
  }

  // One list: docs ascending, and each doc's positions (ascending) as
  // positions[start[i] .. start[i + 1]).
  function list(entry, k) {
    if (!entry) return null;
    if (entry.decoded[k]) return entry.decoded[k];
    const { count, nbytes, off } = entry.lists[k];
    const b = entry.bytes;
    const docs = new Int32Array(count), start = new Int32Array(count + 1);
    const positions = new Int32Array(nbytes);
    let p = off, np = 0, doc = 0;
    const rv = () => {
      let x = 0, scale = 1, c;
      do { c = b[p++]; x += (c & 0x7f) * scale; scale *= 128; } while (c & 0x80);
      return x;
    };
    for (let i = 0; i < count; i++) {
      doc = i === 0 ? rv() : doc + rv();
      docs[i] = doc;
      start[i] = np;
      const npos = rv();
      let pos = 0;
      for (let j = 0; j < npos; j++) { pos += rv(); positions[np++] = pos; }
    }
    start[count] = np;
    const out = { docs, start, positions: positions.subarray(0, np) };
    entry.decoded[k] = out;
    return out;
  }

  function bsearch(arr, x, lo = 0, hi = arr.length) {
    while (lo < hi) {
      const mid = (lo + hi) >>> 1;
      if (arr[mid] < x) lo = mid + 1; else hi = mid;
    }
    return lo < arr.length && arr[lo] === x ? lo : -1;
  }

  // Mark docs where the words occur consecutively in one list each.
  function markPhrase(ls, mark) {
    if (ls.some(l => !l || !l.docs.length)) return;
    if (ls.length === 1) { for (const d of ls[0].docs) mark[d] = 1; return; }
    let pivot = 0;
    ls.forEach((l, i) => { if (l.docs.length < ls[pivot].docs.length) pivot = i; });
    const P = ls[pivot];
    outer:
    for (let i = 0; i < P.docs.length; i++) {
      const d = P.docs[i];
      if (mark[d]) continue;
      const idx = [];
      for (let k = 0; k < ls.length; k++) {
        const j = k === pivot ? i : bsearch(ls[k].docs, d);
        if (j < 0) continue outer;
        idx.push(j);
      }
      const L0 = ls[0], j0 = idx[0];
      for (let a = L0.start[j0]; a < L0.start[j0 + 1]; a++) {
        const p0 = L0.positions[a];
        let ok = true;
        for (let k = 1; k < ls.length && ok; k++) {
          const Lk = ls[k], jk = idx[k];
          ok = bsearch(Lk.positions, p0 + k, Lk.start[jk], Lk.start[jk + 1]) >= 0;
        }
        if (ok) { mark[d] = 1; continue outer; }
      }
    }
  }

  // The four lists: [tossup question, tossup answer, bonus question, bonus
  // answer]; exact-answer keys use the question slot of each table.
  const FIELDS = { tossup: { question: 0, answer: 1 }, bonus: { question: 2, answer: 3 } };

  /* Which docs of one table match. q = { words, searchType, ignoreWordOrder };
     entries = Map word -> shard entry (null when the word isn't indexed).
     Returns a Uint8Array mark per doc (1 = match). */
  function match(q, table, size, entries) {
    const mark = new Uint8Array(size);
    const f = FIELDS[table];
    const get = (w, k) => list(entries.get(w), k);
    if (q.searchType === 'exactAnswer') {
      const keys = q.ignoreWordOrder ? q.words.map(w => '=' + w) : ['=' + q.words.join(' ')];
      const sets = keys.map(key => get(key, f.question));
      if (sets.some(l => !l)) return mark;
      if (sets.length === 1) { for (const d of sets[0].docs) mark[d] = 1; return mark; }
      return intersect(sets.map(l => markOf(l, size)), size);
    }
    const fields = q.searchType === 'question' ? [f.question]
      : q.searchType === 'answer' ? [f.answer] : [f.question, f.answer];
    if (!q.ignoreWordOrder) {
      for (const k of fields) markPhrase(q.words.map(w => get(w, k)), mark);
      return mark;
    }
    // every word somewhere in the searched fields (qbreader: $and of $or)
    const perWord = q.words.map(w => {
      const m = new Uint8Array(size);
      for (const k of fields) { const l = get(w, k); if (l) for (const d of l.docs) m[d] = 1; }
      return m;
    });
    return intersect(perWord, size);
  }

  function markOf(l, size) { const m = new Uint8Array(size); for (const d of l.docs) m[d] = 1; return m; }
  function intersect(marks, size) {
    const out = new Uint8Array(size);
    for (let d = 0; d < size; d++) { let ok = 1; for (const m of marks) if (!m[d]) { ok = 0; break; } out[d] = ok; }
    return out;
  }

  // The words a query needs from the index.
  function neededWords(q) {
    if (q.searchType === 'exactAnswer') {
      return q.ignoreWordOrder ? q.words.map(w => '=' + w) : ['=' + q.words.join(' ')];
    }
    return [...new Set(q.words)];
  }

  // Highlight regexes over fold()ed text: the phrase, or each word alone.
  function escapeRe(s) { return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'); }
  function highlightRegexes(q) {
    const wrap = body => new RegExp('(?<![\\p{L}\\p{N}])' + body + '(?![\\p{L}\\p{N}])', 'gu');
    if (!q.words.length) return [];
    if (q.ignoreWordOrder) return q.words.map(w => wrap(escapeRe(w)));
    return [wrap(q.words.map(escapeRe).join('[^\\p{L}\\p{N}]+'))];
  }

  // [start, end) spans in the original text where a regex matches its fold.
  function matchSpans(text, regexes) {
    if (!text || !regexes.length) return { starts: [], ends: [] };
    const { s, map } = foldMap(text);
    const spans = [];
    for (const re of regexes) {
      re.lastIndex = 0;
      for (const m of s.matchAll(re)) {
        if (!m[0].length) continue;
        spans.push([map[m.index], map[m.index + m[0].length - 1] + (text.codePointAt(map[m.index + m[0].length - 1]) > 0xffff ? 2 : 1)]);
      }
    }
    spans.sort((a, b) => a[0] - b[0]);
    const starts = [], ends = [];
    let lastEnd = -1;
    for (const [a, b] of spans) {
      if (a < lastEnd) { if (b > lastEnd) { ends[ends.length - 1] = b; lastEnd = b; } continue; }
      starts.push(a); ends.push(b); lastEnd = b;
    }
    return { starts, ends };
  }

  const api = { fold, foldMap, words, answerKey, shardOf, parseShard, list, match, neededWords, highlightRegexes, matchSpans };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  else root.DBEngine = api;
})(typeof window !== 'undefined' ? window : this);
