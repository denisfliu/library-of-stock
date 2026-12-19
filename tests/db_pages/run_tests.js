// Database pages search engine (lib/js/db_engine.js) against the index
// built by lib/mirror/db_index.py (fixture from make_fixture.py):
//  1. word splitting, exact-answer keys and shard numbers equal Python's;
//  2. every query's matches equal a brute-force reference that re-reads
//     the documents' text with the same word rules.
// Run: node tests/db_pages/run_tests.js
'use strict';
const fs = require('fs');
const path = require('path');
const E = require('../../lib/js/db_engine.js');

const FIX = path.join(__dirname, 'fixture');
const { docs, strings } = JSON.parse(fs.readFileSync(path.join(FIX, 'texts.json'), 'utf8'));
const meta = JSON.parse(fs.readFileSync(path.join(FIX, 'dbindex/meta.json'), 'utf8'));
let failures = 0, checks = 0;
function eq(a, b, label) {
  checks++;
  if (JSON.stringify(a) !== JSON.stringify(b)) {
    failures++;
    console.log('FAIL ' + label + '\n  got      ' + JSON.stringify(a) + '\n  expected ' + JSON.stringify(b));
  }
}

// 1. Python parity
for (const s of strings) {
  eq(E.words(s.text), s.words, 'words ' + JSON.stringify(s.text));
  eq(E.answerKey(s.text), s.key, 'answerKey ' + JSON.stringify(s.text));
  eq(E.words(s.text).map(w => E.shardOf(w, 1024)), s.shards, 'shardOf ' + JSON.stringify(s.text));
}

// 2. matching vs brute force
const shardCache = new Map();
function entryFor(word) {
  const big = meta.big && meta.big[word];
  const rel = big !== undefined ? 'dbindex/w' + String(big).padStart(4, '0') + '.bin'
    : 'dbindex/s' + String(E.shardOf(word, meta.shards)).padStart(4, '0') + '.bin';
  if (!shardCache.has(rel)) {
    const buf = fs.readFileSync(path.join(FIX, rel));
    shardCache.set(rel, E.parseShard(buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.length)));
  }
  return shardCache.get(rel).get(word) || null;
}
function engine(q, table) {
  const entries = new Map(E.neededWords(q).map(w => [w, entryFor(w)]));
  const size = table === 'tossup' ? meta.tossups : meta.bonuses;
  return [...E.match(q, table, size, entries)].map((m, i) => (m ? i : -1)).filter(i => i >= 0);
}

const hasRun = (ws, run) => ws.some((_, i) => run.every((w, k) => ws[i + k] === w));
function fieldsOf(table, d, searchType) {
  // segments (word lists) per searched field; bonus parts are separate
  if (table === 'tossup') {
    const [q, a] = docs.tossups[d];
    return { question: [E.words(q)], answer: [E.words(a)], answers: [a] }[searchType] || null;
  }
  const [lead, parts, answers] = docs.bonuses[d];
  return { question: [E.words(lead), ...parts.map(E.words)], answer: answers.map(E.words) }[searchType] || null;
}
function reference(q, table) {
  const n = table === 'tossup' ? docs.tossups.length : docs.bonuses.length;
  const out = [];
  for (let d = 0; d < n; d++) {
    let ok;
    if (q.searchType === 'exactAnswer') {
      const answers = table === 'tossup' ? [docs.tossups[d][1]] : docs.bonuses[d][2];
      const keys = new Set(answers.map(E.answerKey));
      ok = q.ignoreWordOrder ? q.words.every(w => keys.has('=' + w)) : keys.has('=' + q.words.join(' '));
    } else {
      const types = q.searchType === 'all' ? ['question', 'answer'] : [q.searchType];
      const segs = types.flatMap(t => fieldsOf(table, d, t));
      ok = q.ignoreWordOrder ? q.words.every(w => segs.some(s => s.includes(w))) : segs.some(s => hasRun(s, q.words));
    }
    if (ok) out.push(d);
  }
  return out;
}

const QUERIES = ['Beethoven', 'ludwig van beethoven', 'van', 'the trial', 'trial the', 'Eroica', 'Fidelio',
  'pathetique', 'dvorak', 'tchaikovsky', 'tchai kov sky', 'odysseus', 'οδυσσευσ', 'istanbul', 'kelvin', 'street',
  'lodz', 'soren kierkegaard', 'new york', 'york new', 'new', 'new york new york', 'the castle', 'castle',
  'josef k', 'symphony no 3', 'nine symphonies', 'prompt on music', 'not there', 'This', 'is the new'];
for (const raw of QUERIES) {
  for (const searchType of ['all', 'question', 'answer', 'exactAnswer']) {
    for (const ignoreWordOrder of [false, true]) {
      const q = { words: E.words(raw), searchType, ignoreWordOrder };
      for (const table of ['tossup', 'bonus']) {
        eq(engine(q, table), reference(q, table), `${table} ${searchType}${ignoreWordOrder ? ' any-order' : ''} "${raw}"`);
      }
    }
  }
}

// 3. highlight spans map back onto the original text
const hl = E.matchSpans('Dvořák’s “New World” and DVORAK', E.highlightRegexes({ words: E.words('dvorak'), ignoreWordOrder: false }));
eq(hl, { starts: [0, 25], ends: [6, 31] }, 'highlight spans');
const hl2 = E.matchSpans('New  York, new-york', E.highlightRegexes({ words: E.words('new york'), ignoreWordOrder: false }));
eq(hl2, { starts: [0, 11], ends: [9, 19] }, 'phrase highlight across punctuation');

console.log(`${checks - failures}/${checks} checks passed`);
if (failures) process.exit(1);
