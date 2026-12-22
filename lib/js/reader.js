// reader.js — the question reader (reader.html).
//
// Runtime data comes entirely from the R2 data plane via qdata.js:
//   catalog.json  — columnar index of every tossup (set/packet/taxonomy/difficulty)
//   topics.json   — wiki overlay: per-topic metadata + backing question ids
//   sets/{slug}.json — full question docs, fetched lazily per set and cached
//
// Everything else (reveal engine, answer checking, stats) runs client-side;
// history lives in localStorage. Tossups only for now — bonuses later.
(function () {
'use strict';

// Focus (tags) and Era facets are off for now — they only cover
// wiki-linked questions, so the Group (overview-section) facet supersedes
// them. Flip to true to re-enable the facets and their practice-tag
// shortcuts (wiki-box tag chips, stats "practice ▸" links).
const FACETS_ON = false;

const $ = id => document.getElementById(id);
const esc = s => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
// answerlines may contain only these formatting tags; escape everything else
const ANS_OK = /<\/?(b|u|i|em|strong)>/;
function answerHTML(a) { return a.split(/(<\/?(?:b|u|i|em|strong)>)/g).map(p => ANS_OK.test(p) ? p : esc(p)).join(''); }

/* ---------- era buckets (subsubcategory facet, derived from topic year) ---------- */
function eraOf(y) {
  if (y == null) return null;
  if (y < 1500) return 'Pre-1500';
  if (y < 1600) return '1500s';
  if (y < 1700) return '1600s';
  if (y < 1800) return '1700s';
  if (y < 1900) return '1800s';
  if (y < 1946) return '1900–1945';
  return 'Post-1945';
}
const ERA_ORDER = ['Pre-1500', '1500s', '1600s', '1700s', '1800s', '1900–1945', 'Post-1945'];

/* ---------- sentence splitting (for the last-n-sentences mode) ---------- */
/* Known abbreviations, plus single-letter initial(ism)s ("W.", "v.",
   "O.B.", "U.S."). MUST stay in lockstep with lib/pipeline/parse.py
   split_sentences — the sentence-embedding index keys on these boundaries. */
const ABBREV = /(?:\b(?:Mr|Mrs|Ms|Dr|St|Sts|Mt|vs|etc|Jr|Sr|Prof|Gen|Col|Fr|ca|e\.g|i\.e|No|Op|Nos)|(?:^|[^A-Za-z])(?:[A-Za-z]\.)*[A-Za-z])\.$/;
function splitSentences(text) {
  const parts = []; let buf = '';
  const tokens = text.split(/(\s+)/);
  for (let i = 0; i < tokens.length; i++) {
    buf += tokens[i];
    const t = tokens[i];
    if (/[.!?][”")\]]*$/.test(t) && !ABBREV.test(t.replace(/[”")\]]+$/, ''))) {
      const rest = tokens.slice(i + 1).join('');
      if (/^\s*[“A-Z0-9”"(]/.test(rest) || !rest.trim()) { parts.push(buf); buf = ''; }
    }
  }
  if (buf.trim()) parts.push(buf);
  return parts.map(s => s.trim()).filter(Boolean);
}

/* ---------- score-clue pacing ----------
   Reveal-unit splitting + slow note-run spans live in the SHARED
   reveal_units.js (canonical copy: qbsuite/qb-scorekeeper
   app/vendor/reveal_units.js, vendored into lib/js/ by build.py —
   edit it THERE, never here). Loaded as a classic script before this
   file (build_reader.py); unit indexes are the buzz-position/power
   contract shared with the scorekeeper. */
const { buildUnits, slowSpans, SLOW_FACTOR } = globalThis.qbRevealUnits;

/* ---------- reading plan (which sentences get revealed) ----------
   Generalizes the last-n trim into a per-sentence read mask so score-clue
   mode (reveal only the sentences containing musical notation) shares one
   model with full and last-n reads.

   bf/LOG measure contract (mirrors the old skipWords + units math exactly
   for full and last-n): walking the question in original order, a hidden
   sentence contributes its word count and a read sentence its unit count.
   bf stays a monotone fraction of the full question, and missedQueryFor
   can invert it from the LOG row alone (sent + sg re-derive the mask). */

// Sentence indexes containing a note run — the shared slowSpans pacing
// detection, run over reveal units (buildUnits splits dash runs like
// "D–D–C♯" into per-note tokens first, same as the reveal pacing sees).
// The sentences the reader slows down for are exactly the ones score
// mode reveals. Keep in lockstep with lib/mirror/notation_scan.js, which
// publishes the catalog's per-tossup notation bit from the same calls.
function scoreMask(sents) {
  const toks = [], sentOf = [];
  sents.forEach((s, i) => {
    for (const u of buildUnits(s.split(/\s+/).filter(Boolean))) {
      toks.push(u.t); sentOf.push(i);
    }
  });
  const mask = sents.map(() => false);
  for (const ti of slowSpans(toks)) mask[sentOf[ti]] = true;
  return mask;
}

// sentSetting = 0 (full) | n (last n) | 'score'. In score mode the giveaway
// (last sentence) is added when `giveaway` is on; a question with no
// notation at all falls back to a full read (mode stays 'full').
function readingPlan(text, sentSetting, giveaway) {
  const sents = splitSentences(text);
  let mask, mode = 'full', scoreSent = null;
  if (sentSetting === 'score') {
    scoreSent = scoreMask(sents);
    if (scoreSent.some(Boolean)) {
      mode = 'score';
      mask = scoreSent.slice();
      if (giveaway && sents.length) mask[sents.length - 1] = true;
    } else mask = sents.map(() => true);
  } else {
    const n = sentSetting || 0;
    const start = (n > 0 && sents.length > n) ? sents.length - n : 0;
    mask = sents.map((_, i) => i >= start);
  }
  // Geometry: per-sentence unit ranges, per-unit measure positions, and
  // char offsets into the read text (read sentences joined by single
  // spaces — buildUnits reconstructs it exactly, same as renderQText).
  const units = [], pos = [], unitSent = [], sentInfo = [];
  let measure = 0, readChar = 0;
  for (let i = 0; i < sents.length; i++) {
    const words = sents[i].split(/\s+/).filter(Boolean);
    if (!mask[i]) {
      sentInfo.push({ hidden: true, words: words.length });
      measure += words.length;
      continue;
    }
    const su = buildUnits(words);
    sentInfo.push({ hidden: false, words: words.length,
      u0: units.length, u1: units.length + su.length, charStart: readChar });
    for (const u of su) { units.push(u); pos.push(measure++); unitSent.push(i); }
    readChar += sents[i].length + 1;
  }
  // Sentinel: the measure just past the last read unit, so pos[buzzAt] is
  // defined for a grace-window buzz (buzzAt === units.length). With no
  // trailing hidden text this equals the total, i.e. bf = 1.
  pos.push(units.length ? pos[units.length - 1] + 1 : 0);
  let startSent = sentInfo.findIndex(s => !s.hidden);
  if (startSent < 0) startSent = 0;
  let skipWords = 0;
  for (let i = 0; i < startSent; i++) skipWords += sentInfo[i].words;
  return { sents, mask, mode, scoreSent, units, pos, unitSent, sentInfo,
           total: measure, startSent, skipWords,
           sentSetting, giveaway: !!giveaway };
}

/* ---------- answer checking ----------
   Grading is qbreader's own checker, vendored verbatim in answer_checker.js
   (window.qbCheckAnswer): full accept/prompt/reject clause parsing, directed
   prompts, abbreviation + underlining logic, typo tolerance. The verdict
   stays a suggestion — the reader always lets you override it. The helpers
   below only derive the drill/stats answerline KEY, not the verdict. */
function normAns(s) {
  return s.normalize('NFD').replace(/[̀-ͯ]/g, '')
    .toLowerCase().replace(/[^a-z0-9\s]/g, ' ').replace(/\s+/g, ' ').trim()
    .replace(/^(the|a|an) /, '');
}
// underlined (<u>…</u>) spans of the raw answer = the required core(s);
// fall back to bold, then to the whole string when there's no markup.
function requiredCores(raw) {
  const grab = re => { const out = []; let m; while ((m = re.exec(raw))) out.push(m[1].replace(/<[^>]+>/g, '')); return out; };
  const u = grab(/<u>(.*?)<\/u>/gis);
  return u.length ? u : grab(/<b>(.*?)<\/b>/gis);
}
// The drill/stats answerline key: the bold-underline CORE (not the full
// accept/prompt clause), so the same answer unifies across questions that
// phrase their accept clauses differently. Falls back to the pre-bracket
// main answer when there's no markup. Mirrors publish.py answer_key so the
// catalog's answerline_values line up with each LOG entry's key.
function answerKey(raw, san) {
  const cores = requiredCores(raw || '').filter(s => s.trim());
  const base = cores.length ? cores[0]
    : (san || (raw || '').replace(/<[^>]+>/g, '')).split(/[\[(]/)[0];
  return normAns(base);
}

/* ---------- data plane ---------- */
let CAT = null;          // catalog.json
let TOPICS = null;       // topics.json .topics
let ID2SLUG = null;      // tossup id -> topic slug
let ID2ROW = null;       // tossup id -> catalog row index
let AKEYS = null;        // distinct answerline id -> normalized key (catalog)
// Parsed set shards (sets/{slug}.json: every tossup + bonus of one set,
// 0.1-2.5 MB of JSON), shared by the reader and the clue lookups. Random
// questions come from a different set almost every time, so an unbounded
// cache grew ~1 MB per question; keep only the few most recently used.
// Values are promises, so concurrent asks for one set share a fetch.
const SHARD_CACHE_MAX = 6;
const shardCache = new Map();   // set slug -> Promise<{tossups: Map, bonuses: Map}>

// Normalized answerline for a catalog row, keyed to match each LOG entry
// (LOG stores normAns(answer_sanitized); the catalog's answerline_values are
// the deduped sanitized answers, re-normalized here so the JS normAns is
// authoritative on both sides). '' when the column isn't published yet.
function rowAns(r) {
  const T = CAT.tossups;
  if (!AKEYS || !T.answerline) return '';
  const id = T.answerline[r];
  return id >= 0 ? (AKEYS[id] || '') : '';
}

function setShard(slug) {
  let p = shardCache.get(slug);
  if (p) {   // least-recently-used order: touch
    shardCache.delete(slug);
    shardCache.set(slug, p);
    return p;
  }
  p = qdataFetch('sets/' + slug + '.json', { keep: false }).then(shard => {
    const t = new Map(), b = new Map();
    for (const pk of shard.packets) {
      for (const tu of pk.tossups || []) t.set(tu._id, tu);
      for (const bn of pk.bonuses || []) b.set(bn._id, bn);
    }
    return { tossups: t, bonuses: b };
  });
  p.catch(() => { if (shardCache.get(slug) === p) shardCache.delete(slug); });   // let a retry refetch
  shardCache.set(slug, p);
  while (shardCache.size > SHARD_CACHE_MAX) shardCache.delete(shardCache.keys().next().value);
  return p;
}
// tossup id -> doc for the set a catalog row belongs to
function shardFor(setIdx) { return setShard(CAT.sets[setIdx].slug).then(e => e.tossups); }

/* ---------- state ---------- */
// Category scope, qbreader-style: cats = picked categories (none picked =
// everything). Inside a picked category everything starts on; subsOff /
// altsOff hold the subcategories and subtypes switched off. sections =
// picked overview groups (catalog section ids), each narrowing only its
// own unit.
const filters = { cats: new Set(), subsOff: new Set(), altsOff: new Set(), tags: new Set(), eras: new Set(), sections: new Set(), diffs: new Set([7]) };
// Set mode: play one set (catalog slug) over a packet range (packet numbers,
// inclusive; null = the set's first/last). While a set is picked the
// difficulty filter, distribution and drill don't apply.
const setPick = { slug: null, from: null, to: null };
let SET_IDX = null;   // catalog set index of setPick.slug (refreshBranchScopes)
// List mode: play only a pasted list of tossup ids (e.g. the questions Anki
// cards were written from, found by anki-guide-backs/cards_to_questions.py).
// It overrides category, difficulty and set; read-aloud and score mode still
// narrow it.
const listPick = { name: null, ids: [], exclude: false };   // exclude: play everything else
let LIST_ROWS = null;   // catalog rows of listPick.ids (refreshBranchScopes)
// Subcategories whose alternate_subcategory (subtype) genuinely partitions
// them — Other Science, Other Fine Arts, Social Science, the Literature
// forms. Computed once from the corpus: real partitions sit at ~100%
// coverage, incidental mis-tags (a few VFA/AFA/Mythology rows) at ~0-2%, so
// a 50% floor cleanly separates them. Only these feed the subtype facet.
let SUBTYPED_SUBS = null;
// Static taxonomy maps (from the corpus): which category each subcategory
// belongs to, and which subtypes occur under each subcategory / category.
// These drive the category picker and the scope semantics in rowInScope.
let CAT_OF_SUB = null;    // sub name -> its category name
let ALTS_OF_SUB = null;   // sub name -> Set of subtype names occurring in it
let CATS_OF_ALT = null;   // subtype name -> Set of category names it occurs in
let UNIT_SET = null;      // overview unit slugs present in the catalog's section table
let CAT_OF_UNIT = null;   // unit slug -> the category holding most of its rows
// A unit needs a real presence in the scope (GROUP_UNIT_FLOOR rows) to get
// a block in the Group column — the corpus has stray mis-sectioned rows (a
// "Math" question sectioned under religion) that must not surface foreign
// units.
const GROUP_UNIT_FLOOR = 5;

function computeSubtypedSubs() {
  const T = CAT.tossups, n = T.id.length, tot = {}, have = {}, pair = {};
  CAT_OF_SUB = {}; ALTS_OF_SUB = {}; CATS_OF_ALT = {};
  for (let r = 0; r < n; r++) {
    const s = subName(T.subcategory[r]); if (!s) continue;
    tot[s] = (tot[s] || 0) + 1;
    CAT_OF_SUB[s] = catName(T.category[r]);
    if (T.alternate_subcategory[r] >= 0) {
      have[s] = (have[s] || 0) + 1;
      const k = s + '\x00' + altName(T.alternate_subcategory[r]);
      pair[k] = (pair[k] || 0) + 1;
    }
  }
  SUBTYPED_SUBS = new Set();
  for (const s in tot) if ((have[s] || 0) >= 30 && have[s] / tot[s] >= 0.5) SUBTYPED_SUBS.add(s);
  // taxonomy maps only from real partitions: subtype-bearing subs and
  // (sub, subtype) pairs with a genuine presence — a lone mis-tagged row
  // (a Mythology question marked "Math") must not teach the hierarchy
  // that Math lives under Mythology.
  for (const k in pair) {
    const [s, a] = k.split('\x00');
    if (!SUBTYPED_SUBS.has(s) || pair[k] < 10) continue;
    (ALTS_OF_SUB[s] = ALTS_OF_SUB[s] || new Set()).add(a);
    (CATS_OF_ALT[a] = CATS_OF_ALT[a] || new Set()).add(CAT_OF_SUB[s]);
  }
  // Overview units, and the category each one belongs to (by its rows'
  // majority, so stray rows can't tie a unit to a foreign category).
  UNIT_SET = new Set((CAT.section_values || []).map(v => v && v[0]).filter(Boolean));
  CAT_OF_UNIT = {};
  const uc = {};
  for (let r = 0; r < n; r++) {
    const c = catName(T.category[r]); if (!c) continue;
    const u = rowUnit(subName(T.subcategory[r]), altName(T.alternate_subcategory[r]));
    if (!u || !UNIT_SET.has(u)) continue;
    const m = uc[u] || (uc[u] = {});
    m[c] = (m[c] || 0) + 1;
  }
  for (const u in uc) CAT_OF_UNIT[u] = Object.keys(uc[u]).reduce((a, c) => (uc[u][c] > uc[u][a] ? c : a));
}
// The overview unit a row belongs to (lib/units.py slugs): its subtype when
// that subtype is a unit of its own (Opera, Math, Psychology), else its
// subcategory (Visual Fine Arts, Mythology).
const unitSlug = name => name ? name.toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_+|_+$/g, '') : null;
function rowUnit(s, a) {
  if (a && SUBTYPED_SUBS && SUBTYPED_SUBS.has(s)) {
    const u = unitSlug(a);
    if (!UNIT_SET || UNIT_SET.has(u)) return u;
  }
  return unitSlug(s);
}

// Display order for the category picker (qbreader's taxonomy order). Names
// the corpus has that aren't listed here follow, alphabetically.
const QB_CATS = ['Literature', 'History', 'Science', 'Fine Arts', 'Religion', 'Mythology', 'Philosophy',
  'Social Science', 'Current Events', 'Geography', 'Other Academic', 'Pop Culture'];
const QB_SUBS = {
  'Literature': ['American Literature', 'British Literature', 'Classical Literature', 'European Literature', 'World Literature', 'Other Literature'],
  'History': ['American History', 'Ancient History', 'European History', 'World History', 'Other History'],
  'Science': ['Biology', 'Chemistry', 'Physics', 'Other Science'],
  'Fine Arts': ['Visual Fine Arts', 'Auditory Fine Arts', 'Other Fine Arts'],
  'Pop Culture': ['Movies', 'Music', 'Sports', 'Television', 'Video Games', 'Other Pop Culture'],
};
const QB_ALTS = {
  'Literature': ['Drama', 'Long Fiction', 'Poetry', 'Short Fiction', 'Misc Literature'],
  'Science': ['Math', 'Astronomy', 'Computer Science', 'Earth Science', 'Engineering', 'Misc Science'],
  'Fine Arts': ['Architecture', 'Dance', 'Film', 'Jazz', 'Musicals', 'Opera', 'Photography', 'Misc Arts'],
  'Social Science': ['Anthropology', 'Economics', 'Linguistics', 'Psychology', 'Sociology', 'Other Social Science'],
};
const inOrder = (names, order) => {
  const pos = new Map((order || []).map((n, i) => [n, i]));
  return [...names].sort((a, b) => (pos.has(a) ? pos.get(a) : 1e3) - (pos.has(b) ? pos.get(b) : 1e3) || a.localeCompare(b));
};
function pickerCats() {
  return inOrder(new Set(Object.values(CAT_OF_SUB).filter(Boolean)), QB_CATS);
}
// A category's subcategories, as picker buttons (none for one-subcategory
// categories like Mythology, whose only subcategory is itself).
function catSubs(c) {
  const subs = Object.keys(CAT_OF_SUB).filter(s => CAT_OF_SUB[s] === c && s !== c);
  return subs.length > 1 ? inOrder(subs, QB_SUBS[c]) : [];
}
function catAlts(c) {
  return inOrder(Object.keys(CATS_OF_ALT).filter(a => CATS_OF_ALT[a].has(c)), QB_ALTS[c]);
}

// Scope semantics. Group picks narrow only their own unit: PICK_UNITS =
// the units that have a pick.
let PICK_UNITS = new Set();
function refreshBranchScopes() {
  if (!CAT) return;
  if (!SUBTYPED_SUBS) computeSubtypedSubs();
  const SV = CAT.section_values || [];
  PICK_UNITS = new Set([...filters.sections].map(id => SV[id] && SV[id][0]).filter(Boolean));
  LIST_ROWS = null;
  if (listPick.ids.length) LIST_ROWS = new Set(listPick.ids.map(id => ID2ROW.get(id)).filter(r => r != null));
  SET_IDX = null;
  if (setPick.slug) {
    const i = CAT.sets.findIndex(s => s.slug === setPick.slug);
    if (i >= 0) SET_IDX = i;
  }
}
// A subtype switch applies only where the subtype genuinely partitions the
// subcategory, so a stray mis-tagged row elsewhere isn't caught by it.
function altOff(s, a) {
  return a != null && filters.altsOff.has(a) && !!(ALTS_OF_SUB[s] && ALTS_OF_SUB[s].has(a));
}
// Taxonomy membership; c/s/a are the row's names.
function taxPass(c, s, a) {
  if (filters.cats.size && !filters.cats.has(c)) return false;
  if (filters.subsOff.has(s)) return false;
  return !altOff(s, a);
}
// Group membership: u = the row's unit, sec = its section id.
function secPass(u, sec) {
  return !PICK_UNITS.has(u) || filters.sections.has(sec);
}
// Picker actions, qbreader semantics: picking a category turns on all of it
// (clearing anything switched off inside it); switching off a category's
// last subcategory drops the category.
function setCat(c, on) {
  if (on) filters.cats.add(c); else filters.cats.delete(c);
  for (const s of Object.keys(CAT_OF_SUB)) if (CAT_OF_SUB[s] === c) filters.subsOff.delete(s);
  for (const a of catAlts(c)) filters.altsOff.delete(a);
}
function toggleSub(c, s) {
  if (filters.subsOff.has(s)) filters.subsOff.delete(s); else filters.subsOff.add(s);
  if (catSubs(c).every(x => filters.subsOff.has(x))) setCat(c, false);
}
function toggleAlt(a) {
  if (filters.altsOff.has(a)) filters.altsOff.delete(a); else filters.altsOff.add(a);
}
// Drop switches and group picks that no picked category holds any more, so
// they can't keep filtering the queue from out of view.
function pruneOrphanedPicks() {
  if (!CAT) return;
  if (!SUBTYPED_SUBS) computeSubtypedSubs();
  if (!filters.cats.size) { filters.subsOff.clear(); filters.altsOff.clear(); filters.sections.clear(); return; }
  for (const s of [...filters.subsOff]) if (!filters.cats.has(CAT_OF_SUB[s])) filters.subsOff.delete(s);
  for (const a of [...filters.altsOff])
    if (![...(CATS_OF_ALT[a] || [])].some(c => filters.cats.has(c))) filters.altsOff.delete(a);
  const SV = CAT.section_values || [];
  for (const id of [...filters.sections]) {
    const u = SV[id] && SV[id][0];
    if (!u || !filters.cats.has(CAT_OF_UNIT[u])) filters.sections.delete(id);
  }
}
// Saved settings from before the qbreader picker stored picks (subs /
// subsubs narrowing their own category). Same scope, as switches.
function migrateOldScope(p) {
  if (!CAT) return;
  if (!SUBTYPED_SUBS) computeSubtypedSubs();
  const subs = new Set(p.subs || []), alts = new Set(p.subsubs || []);
  for (const c of (p.cats || [])) {
    const cs = catSubs(c), ca = catAlts(c);
    const subPicks = cs.filter(s => subs.has(s)), altPicks = ca.filter(a => alts.has(a));
    if (!subPicks.length && !altPicks.length) continue;   // the category was whole
    for (const s of cs) {
      const sAlts = [...(ALTS_OF_SUB[s] || [])];
      const picked = sAlts.filter(a => alts.has(a));
      if (picked.length) { for (const a of sAlts) if (!alts.has(a)) filters.altsOff.add(a); }
      else if (!subs.has(s)) filters.subsOff.add(s);
    }
  }
}
// The Group column's model (pure; sliced by tests/reader_facets): for each
// unit in the scope, its groups. Counts come from rows passing every filter
// except the group picks themselves. Units follow the picker's taxonomy
// order; a unit below GROUP_UNIT_FLOOR rows shows only if it has a pick; a
// group needs >=3 rows (or a pick) so stray mis-sectioned rows can't
// surface one. Empty until a category is picked.
function groupModel() {
  if (!CAT || !filters.cats.size || !CAT.tossups.section) return [];
  refreshBranchScopes();
  const T = CAT.tossups, n = T.id.length, SV = CAT.section_values || [];
  const per = {}, label = {};
  for (let r = 0; r < n; r++) {
    if (!rowInScope(r, 'sub')) continue;
    const s = subName(T.subcategory[r]), a = altName(T.alternate_subcategory[r]);
    const u = rowUnit(s, a);
    if (!u || !UNIT_SET.has(u)) continue;
    const m = per[u] || (per[u] = { rows: 0, sec: {} });
    m.rows++;
    const sec = T.section[r];
    if (sec >= 0 && SV[sec] && SV[sec][0] === u) m.sec[sec] = (m.sec[sec] || 0) + 1;
    if (!label[u]) label[u] = u === unitSlug(a) ? a : s;
  }
  const order = [];
  for (const c of pickerCats()) {
    const subs = Object.keys(CAT_OF_SUB).filter(s => CAT_OF_SUB[s] === c);
    for (const s of inOrder(subs, QB_SUBS[c])) {
      order.push(unitSlug(s));
      for (const a of inOrder([...(ALTS_OF_SUB[s] || [])], QB_ALTS[c])) order.push(unitSlug(a));
    }
  }
  const out = [];
  for (const u of order) {
    const m = per[u]; if (!m || out.some(x => x.u === u)) continue;
    const ids = Object.keys(m.sec).map(Number)
      .filter(id => m.sec[id] >= 3 || filters.sections.has(id))
      .sort((a, b) => m.sec[b] - m.sec[a]);
    for (const id of filters.sections)
      if (SV[id] && SV[id][0] === u && !ids.includes(id)) ids.push(id);
    const picked = ids.some(id => filters.sections.has(id));
    if (ids.length < 2 || (m.rows < GROUP_UNIT_FLOOR && !picked)) continue;
    out.push({ u, label: label[u], rows: m.rows, ids });
  }
  return out;
}
// Standard quizbowl category distribution (relative weights, ~per 20-tossup
// packet) — what qbreader samples by, instead of the raw corpus frequency.
// Pop Culture is 0 by default (excluded from the academic distribution); the
// user can raise it. Keys must match catalog category values.
const DEFAULT_DIST = {
  'Literature': 4, 'History': 4, 'Science': 4, 'Fine Arts': 3,
  'Mythology': 1, 'Religion': 1, 'Philosophy': 1, 'Social Science': 1,
  'Geography': 1, 'Current Events': 0.5, 'Other Academic': 0.5, 'Pop Culture': 0,
};
// distSub: sparse nested splits under a category / subcategory, keyed by the
// parent's name (category and subcategory names are globally unique) —
// distSub['Science'] = { Biology: 2, ... } splits Science's share across its
// subcategories; distSub['Other Science'] splits that sub across its
// subtypes. A missing group or child means weight 1 (even split).
// sent: 0 = full read, n = last n sentences, 'score' = score-clue mode
// (only notation sentences revealed; scoreGiveaway adds the FTP sentence).
const settings = { wpm: 380, sent: 0, scoreGiveaway: true, drill: false, focus: 55,  // focus = raw 0..100 (broad..targeted)
  dist: { ...DEFAULT_DIST }, distSub: {}, useDist: true, exactDist: false, voice: false, vrate: 0.95, multibuzz: false };
function scoreModeOn() { return settings.sent === 'score'; }
let queue = [], qpos = -1;
let room = null;         // multiplayer room (null = solo play); see the "multiplayer rooms" block
let cur = null;
let phase = 'idle';      // idle|loading|reading|paused|buzzed|selfgrade|done
let wordIdx = 0, tick = null, graceTimer = null, graceAnim = null;
let buzzAt = null;
let history = [];   // finished questions, oldest first (the previous-question cards)

const STORE = 'losReaderStatsV1';
let LOG = [];
try { LOG = JSON.parse(localStorage.getItem(STORE) || '[]'); } catch (e) {}
// Migrate v1 entries: old records stored `pct` (buzz depth 0–100) instead of
// `bf` (buzz fraction 0–1); section/diff/ans/pow are simply absent (treated
// as unknown by the aggregators). Pre-sync records also lack `ts` — they get
// small synthetic ordinals so cross-device dedup (keyed id+ts) stays unique
// while preserving their order.
let _synthTs = 0;
for (const r of LOG) {
  if (r.bf === undefined) r.bf = (r.pct != null) ? r.pct / 100 : null;
  if (typeof r.ts !== 'number') r.ts = ++_synthTs;
}
function saveLog() { try { localStorage.setItem(STORE, JSON.stringify(LOG)); } catch (e) {} }
// LOG rows recorded since this page load — the missed-clues report scope.
const sessionRows = [];
// Questions heard in a multiplayer room without buzzing while someone else
// answered them (or that went dead before you'd heard the start). They get
// no LOG row — that would count against you as dead — but the History tab,
// the session column and the queue's unseen-first order still list them.
// Same row shape as LOG plus `by` (who got it) and no `res`. Per device.
const HEARD = 'losReaderHeardV1';
const HEARD_MAX = 5000;
let HEARD_LOG = [];
try { HEARD_LOG = JSON.parse(localStorage.getItem(HEARD) || '[]'); } catch (e) {}
function saveHeard() { try { localStorage.setItem(HEARD, JSON.stringify(HEARD_LOG)); } catch (e) {} }
const sessionHeard = [];
// Every question id this device has played or heard (the queue's "seen").
function seenIds() {
  const ids = new Set(LOG.map(rec => rec.id));
  for (const h of HEARD_LOG) ids.add(h.id);
  return ids;
}

/* ---------- cross-device sync surface (lib/js/sync.js) ----------
   sync.js is pure transport: it pushes LOG records to the backend and feeds
   remote records back through mergeLog. Records carry a private `_p` flag
   ("pushed") that the stats/drill aggregators ignore. */
window.losReaderHook = {
  getLog: () => LOG,
  save: saveLog,
  onRecord: null,   // sync.js assigns; fired after each attempt is recorded
  // Merge remote records into LOG: dedupe by (id, ts), keep chronological
  // order so the SRS replay stays deterministic across devices.
  mergeLog(entries) {
    const seen = new Set(LOG.map(r => r.id + '/' + r.ts));
    let added = 0;
    for (const r of entries) {
      if (r.bf === undefined) r.bf = (r.pct != null) ? r.pct / 100 : null;
      const k = r.id + '/' + r.ts;
      if (seen.has(k)) continue;
      seen.add(k); LOG.push(r); added++;
    }
    if (added) {
      LOG.sort((a, b) => (a.ts || 0) - (b.ts || 0));
      saveLog();
      if (settings.drill && CAT) rebuildQueue();
      if ($('view-stats').style.display !== 'none') renderStats();
    }
    return added;
  },
};

/* ---------- clue-search engine wiring (lib/js/clue_search.js) ----------
   Providers are functions: sync.js loads after this file and assigns
   hook.searchBase/searchAuth, so they must be read at call time. */
losClueSearch.configure({
  syncBase: () => window.losReaderHook.searchBase,
  getAuth: () => window.losReaderHook.searchAuth ? window.losReaderHook.searchAuth() : null,
});
function syncCsUI() {
  const m = losClueSearch.mode();
  for (const b of $('csmode').querySelectorAll('button'))
    b.classList.toggle('on', b.dataset.m === m);
}

/* ---------- filtering over the catalog ---------- */
const catName = i => i >= 0 ? CAT.category_values[i] : null;
const subName = i => i >= 0 ? CAT.subcategory_values[i] : null;
const altName = i => i >= 0 ? CAT.alternate_subcategory_values[i] : null;

function rowInScope(r, upTo) {
  const T = CAT.tossups;
  // Read-aloud restricts the whole corpus to questions that have audio, so
  // every facet count and the queue reflect only playable questions.
  if (audioMode() && !hasAudio(T.id[r])) return false;
  // Score-clue mode restricts to questions with musical notation via the
  // catalog's notation column (published by lib/mirror/publish.py from the
  // same note-run detection). An older catalog without the column applies
  // no restriction here — loadNext then skips non-notation questions after
  // the shard loads.
  if (scoreModeOn() && T.notation && !T.notation[r]) return false;
  // List mode: the pasted tossups, whatever the category and set filters say;
  // the difficulty filter still narrows them ("only college questions").
  // An "except" list is the complement: the usual filters, minus the listed tossups.
  if (LIST_ROWS && !listPick.exclude) return LIST_ROWS.has(r) && (!filters.diffs.size || filters.diffs.has(T.difficulty[r]));
  if (LIST_ROWS && LIST_ROWS.has(r)) return false;
  // Set mode: one set, a packet range; the set's own difficulty stands.
  if (SET_IDX != null) {
    if (T.set[r] !== SET_IDX) return false;
    const p = T.packet ? T.packet[r] : null;
    if (p != null && ((setPick.from != null && p < setPick.from) || (setPick.to != null && p > setPick.to))) return false;
  }
  const c = catName(T.category[r]);
  if (filters.cats.size && !filters.cats.has(c)) return false;
  if (upTo === 'cat') return true;
  const s = subName(T.subcategory[r]), a = altName(T.alternate_subcategory[r]);
  if (!taxPass(c, s, a)) return false;
  if (SET_IDX == null && filters.diffs.size && !filters.diffs.has(T.difficulty[r])) return false;
  if (upTo === 'sub') return true;
  // Overview-section filter: T.section is a catalog column, so it applies
  // to every question, wiki-linked or not (unlike tags/eras below).
  if (filters.sections.size && T.section && !secPass(rowUnit(s, a), T.section[r])) return false;
  if (filters.tags.size || filters.eras.size) {
    const slug = ID2SLUG.get(T.id[r]);
    if (!slug) return false;
    const t = TOPICS[slug];
    if (filters.tags.size && !(t.tags || []).some(x => filters.tags.has(x))) return false;
    if (filters.eras.size && !filters.eras.has(eraOf(t.year))) return false;
  }
  return true;
}

function chip(label, count, on) {
  const b = document.createElement('button');
  b.className = 'chip' + (on ? ' on' : '');
  b.innerHTML = esc(label) + (count != null ? ' <span class="n">' + count + '</span>' : '');
  return b;
}

// Difficulty chips (counts react to the rest of the scope), the category
// picker when it's open, and the pills.
function renderFilters() {
  if (!CAT) return;   // clicks before the catalog loads
  refreshBranchScopes();
  const T = CAT.tossups, n = T.id.length;
  const diffCount = {};
  if (LIST_ROWS && !listPick.exclude) {
    // List mode: count the list's own tossups, which ignore the category filter.
    for (const r of LIST_ROWS) {
      if (audioMode() && !hasAudio(T.id[r])) continue;
      const d = T.difficulty[r];
      if (d > 0) diffCount[d] = (diffCount[d] || 0) + 1;
    }
  }
  for (let r = 0; r < (LIST_ROWS && !listPick.exclude ? 0 : n); r++) {
    if (LIST_ROWS && LIST_ROWS.has(r)) continue;   // an except list's tossups
    const c = catName(T.category[r]);
    if (!c) continue;
    if (audioMode() && !hasAudio(T.id[r])) continue;
    const s = subName(T.subcategory[r]), a = altName(T.alternate_subcategory[r]);
    if (!taxPass(c, s, a)) continue;
    if (filters.sections.size && T.section && !secPass(rowUnit(s, a), T.section[r])) continue;
    const d = T.difficulty[r];
    if (d > 0) diffCount[d] = (diffCount[d] || 0) + 1;
  }
  const diffs = Object.keys(diffCount).map(Number).sort((a, b) => a - b);
  $('f-diffs').innerHTML = '';
  for (const d of diffs) {
    const c = chip(String(d), diffCount[d], filters.diffs.has(d));
    c.onclick = () => { filters.diffs.has(d) ? filters.diffs.delete(d) : filters.diffs.add(d); onFilter(); };
    $('f-diffs').appendChild(c);
  }
  if (!$('catmodal').hidden) renderCatModal();
  if (POPS.set && POPS.set.isOpen()) renderSetPop();
  updateScopeBadge();
}

/* ---------- category picker: qbreader's modal, plus groups ----------
   Three columns of colour-coded buttons (Category, Subcategory, Alternate
   Subcategory) with qbreader's semantics — picking a category picks
   everything under it; click a subcategory or subtype to drop it — and a
   Group column: the overview groups of each unit in scope, "All" until you
   pick some, which then narrow that unit only. */
const CAT_KEY = { 'Literature': 'k-lit', 'History': 'k-hist', 'Science': 'k-sci', 'Fine Arts': 'k-arts' };
function renderCatModal() {
  const escA = v => esc(v).replace(/"/g, '&quot;');
  const k = c => CAT_KEY[c] || 'k-other';
  const btn = (kind, v, c, on) => '<button type="button" class="cb ' + k(c) + '" data-k="' + kind + '" data-v="' + escA(v)
    + '" data-c="' + escA(c) + '" aria-pressed="' + on + '">' + esc(v) + '</button>';
  const cats = pickerCats();
  let subs = '', alts = '';
  for (const c of cats) {
    if (!filters.cats.has(c)) continue;
    for (const s of catSubs(c)) subs += btn('sub', s, c, !filters.subsOff.has(s));
    for (const a of catAlts(c)) alts += btn('alt', a, c, !filters.altsOff.has(a));
  }
  $('c-cat').innerHTML = cats.map(c => btn('cat', c, c, filters.cats.has(c))).join('');
  $('c-sub').innerHTML = subs || '<p class="chint">' + (filters.cats.size ? 'No subcategories.' : 'Pick a category.') + '</p>';
  $('c-alt').innerHTML = alts;
  const SV = CAT.section_values || [];
  let g = '';
  for (const m of groupModel()) {
    const picks = m.ids.filter(id => filters.sections.has(id)).length;
    const kc = k(CAT_OF_UNIT[m.u]);
    g += '<div class="gunit ' + kc + '"><div class="guhead"><b>' + esc(m.label) + '</b><span>'
      + (picks ? picks + ' of ' + m.ids.length : 'all ' + m.ids.length) + '</span>'
      + '<button type="button" class="gall" data-k="gall" data-u="' + escA(m.u) + '" aria-pressed="' + !picks + '">All</button></div>'
      + '<div class="gchips">' + m.ids.map(id => '<button type="button" class="gb" data-k="grp" data-id="' + id + '" aria-pressed="'
        + filters.sections.has(id) + '">' + esc(SV[id] ? SV[id][1] : '?') + '</button>').join('') + '</div></div>';
  }
  $('c-grp').innerHTML = g || '<p class="chint">' + (filters.cats.size ? 'No groups for this scope.' : 'Pick a category.') + '</p>';
  $('catcount').textContent = queueSize().toLocaleString() + ' tossups';
}
function openCatModal(open) {
  $('catmodal').hidden = !open;
  $('pill-scope').classList.toggle('open', open);
  $('pill-scope').setAttribute('aria-expanded', open ? 'true' : 'false');
  if (open) { renderCatModal(); $('catclose').focus(); }
  else $('pill-scope').focus();
}
function onCatModalClick(e) {
  if (e.target === $('catmodal') || e.target.closest('#catclose')) { openCatModal(false); return; }
  if (e.target.closest('#cattoggle')) {
    const cats = pickerCats(), all = cats.every(c => filters.cats.has(c));
    for (const c of cats) setCat(c, !all);
    onFilter(); return;
  }
  const b = e.target.closest('[data-k]'); if (!b) return;
  const kind = b.dataset.k;
  if (kind === 'cat') setCat(b.dataset.v, !filters.cats.has(b.dataset.v));
  else if (kind === 'sub') toggleSub(b.dataset.c, b.dataset.v);
  else if (kind === 'alt') toggleAlt(b.dataset.v);
  else if (kind === 'gall') {
    const SV = CAT.section_values || [];
    for (const id of [...filters.sections]) if (SV[id] && SV[id][0] === b.dataset.u) filters.sections.delete(id);
  } else if (kind === 'grp') {
    const id = Number(b.dataset.id);
    if (filters.sections.has(id)) filters.sections.delete(id); else filters.sections.add(id);
  }
  onFilter();
}

function candidateRows() {
  const T = CAT.tossups;
  refreshBranchScopes();
  if (LIST_ROWS && !listPick.exclude) return [...LIST_ROWS].filter(r => rowInScope(r, 'all'));
  // facet filters restrict to wiki-linked questions; walk those ids directly
  if (filters.tags.size || filters.eras.size) {
    const rows = [];
    for (const slug in TOPICS) {
      const t = TOPICS[slug];
      if (filters.tags.size && !(t.tags || []).some(x => filters.tags.has(x))) continue;
      if (filters.eras.size && !filters.eras.has(eraOf(t.year))) continue;
      for (const id of (t.tossups || [])) {
        const r = ID2ROW.get(id);
        if (r != null && rowInScope(r, 'all')) rows.push(r);
      }
    }
    return rows;
  }
  const rows = [];
  for (let r = 0; r < T.id.length; r++) if (rowInScope(r, 'all')) rows.push(r);
  return rows;
}
function queueSize() { return candidateRows().length; }

function onFilter() { pruneOrphanedPicks(); renderFilters(); rebuildQueue(); savePrefs(); }

/* ---------- drill: buzz-graded spaced repetition ----------
   Anki without a wall clock: "time" is measured in attempts played, not
   days (LOG.length is the logical clock). Each ANSWERLINE carries an
   FSRS-lite state {stab, diff, reps, lapses, last} derived by replaying
   your whole history in order:

     - stab (stability) = the review interval, in attempts, at which
       retrievability decays to TARGET_R. It multiplies up on every pass
       (bigger jumps for early/quick buzzes) and collapses on a miss, so a
       well-known answer drifts to long intervals and a shaky one stays
       close — the schedule reviews strengths occasionally and weaknesses
       constantly from one mechanism.
     - diff (intrinsic difficulty) eases on quick correct buzzes, rises on
       misses (a neg is worse than a dead — you had a misconception).

   The grade is read straight off the buzz: celerity IS the review quality
   (power/early -> Easy -> big stability jump; giveaway -> Hard -> small).

   A candidate question's weight blends three drives:
     - DUE:  how overdue its answerline is (retrievability below TARGET_R).
     - WEAK: its answerline's difficulty and lapse count.
     - NEW:  unseen answerlines, steered toward your weak areas via a
       hierarchical section/subcategory weakness prior (cold-start).
   The focus slider morphs the blend (broad = schedule-driven, revisits
   strengths on time; targeted = hammer the worst items) and doubles as a
   sampling temperature. Sampling is Efraimidis–Spirakis (no replacement). */
const GAMMA = 0.5, PRIOR_M = 5, EXPLORE = 0.4;
const STAB0 = 2, STAB_MIN = 1, STAB_MAX = 500, DIFF0 = 5;
const FACTOR = 9, TARGET_R = 0.9, MIN_GAP = 8;
// per-attempt AREA weakness (drives cold-start priors): miss = 1.0, a
// correct buzz = GAMMA x buzz-fraction (a late correct is partially weak).
function _attemptWeakness(r) {
  return r.res === 'C' ? GAMMA * (r.bf == null ? 0.5 : r.bf) : 1.0;
}
const _clamp = (x, lo, hi) => Math.max(lo, Math.min(hi, x));
// Fold one attempt into an answerline's FSRS-lite state.
function _applyReview(st, r) {
  if (r.res === 'C') {
    const q = _clamp(1 - (r.bf == null ? 0.5 : r.bf), 0, 1);  // celerity = grade
    st.diff = _clamp(st.diff - 0.15 * (q - 0.4), 1, 10);
    const growth = 1 + (11 - st.diff) / 10 * (0.4 + q);       // ~1.1 .. ~2.4
    st.stab = Math.min(STAB_MAX, st.stab * growth);
  } else {
    st.diff = _clamp(st.diff + (r.res === 'W' ? 1.1 : 0.8), 1, 10);  // neg worse
    st.stab = Math.max(STAB_MIN, st.stab * 0.35);
    st.lapses++;
  }
  st.reps++;
}
function masteryModel() {
  const C = LOG.length;
  const item = new Map();                 // answerline -> FSRS-lite state
  let sumAll = 0, nAll = 0;
  const sec = new Map(), sub = new Map();
  const addP = (m, k, w) => { if (k == null) return; let a = m.get(k); if (!a) { a = { s: 0, n: 0 }; m.set(k, a); } a.s += w; a.n++; };
  for (let i = 0; i < LOG.length; i++) {
    const r = LOG[i];
    const w = _attemptWeakness(r); sumAll += w; nAll++;
    addP(sec, r.section, w); addP(sub, r.sub, w);
    const key = r.ans;
    if (key) {
      let st = item.get(key);
      if (!st) { st = { stab: STAB0, diff: DIFF0, reps: 0, lapses: 0, last: i }; item.set(key, st); }
      _applyReview(st, r);
      st.last = i;
    }
  }
  const W0 = nAll ? sumAll / nAll : 0.5;
  const prior = (m, k) => { const a = m.get(k); return a ? (a.s + PRIOR_M * W0) / (a.n + PRIOR_M) : W0; };
  return { C, W0, item, secWk: k => prior(sec, k), subWk: k => prior(sub, k) };
}
function drillWeight(row, M, mix) {
  const T = CAT.tossups;
  const sid = T.section[row];
  const S = sid >= 0 && CAT.section_values[sid] ? CAT.section_values[sid][1] : null;
  const subN = subName(T.subcategory[row]);
  const key = rowAns(row);
  const st = key ? M.item.get(key) : null;
  if (!st) {                               // unseen answerline: explore weak areas
    const prior = (S ? M.secWk(S) : M.W0) * (subN ? M.subWk(subN) : M.W0);
    return mix.wNew * (0.5 + prior) + EXPLORE;
  }
  const elapsed = M.C - st.last;
  if (elapsed < MIN_GAP) return 1e-3;      // just saw this answerline — hold off
  const R = 1 / (1 + elapsed / (FACTOR * st.stab));
  const due = Math.max(0, TARGET_R - R);            // overdue amount (0..0.9)
  const weak = (st.diff / 10) * (1 + 0.15 * st.lapses);
  return Math.max(mix.wDue * due + mix.wWeak * weak + 1e-3, 1e-4);
}

// Pure model for distribution sampling (sliced by tests/reader_dist): the
// per-row sampling weight under the nested weight chain
//   w(cat) * w(sub | cat) * w(alt | sub),
// each level normalized over the cells present in `cells`, so absent or
// filtered-out branches redistribute to their in-scope siblings (same as the
// old category-only behavior). cells[i] = { c, s, a } — s/a are '' when the
// row has none; the alt level only exists for subtype-bearing subs
// (`subtyped`). Weights come from `dist` (flat category weights) and
// `distSub` (sparse per-parent child splits; a missing group or child means
// weight 1 = even split). A zero weight excludes the branch unless it is
// explicitly picked in the scope filters (`picked`) — the same escape hatch
// the category level always had. Returns one weight per cell (null =
// excluded), already divided by the cell's row count so every row of a cell
// gets an equal slice of the cell's share.
function distWeights(cells, { dist, distSub, subtyped, picked }) {
  const catW = c => {
    let w = Math.max(0, dist[c] || 0);
    if (picked.cats.has(c) && w === 0) w = 1;
    return w;
  };
  const splitW = (parent, name, isPicked) => {
    const g = distSub[parent];
    let w = g && typeof g[name] === 'number' ? Math.max(0, g[name]) : 1;
    if (isPicked && w === 0) w = 1;
    return w;
  };
  const subW = (c, s) => s ? splitW(c, s, picked.subs.has(s)) : 1;
  const altW = (s, a) => a ? splitW(s, a, picked.subsubs.has(a)) : 1;
  const key = (c, s, a) => c + '\x00' + s + '\x00' + (subtyped.has(s) ? a : '');
  const catSeen = {}, subSeen = {}, altSeen = {}, cellCnt = {};
  for (const { c, s, a } of cells) {
    catSeen[c] = 1;
    (subSeen[c] = subSeen[c] || {})[s] = 1;
    if (subtyped.has(s)) (altSeen[s] = altSeen[s] || {})[a] = 1;
    const k = key(c, s, a);
    cellCnt[k] = (cellCnt[k] || 0) + 1;
  }
  let catDen = 0; for (const c in catSeen) catDen += catW(c);
  const subDen = {}, altDen = {};
  for (const c in subSeen) { let t = 0; for (const s in subSeen[c]) t += subW(c, s); subDen[c] = t; }
  for (const s in altSeen) { let t = 0; for (const a in altSeen[s]) t += altW(s, a); altDen[s] = t; }
  return cells.map(({ c, s, a }) => {
    let w = catDen > 0 ? catW(c) : 1;   // every category zeroed -> uniform shares
    if (w <= 0) return null;
    const sw = subW(c, s);
    if (subDen[c] > 0) { if (sw <= 0) return null; w *= sw / subDen[c]; }
    if (subtyped.has(s)) {
      const aw = altW(s, a);
      if (altDen[s] > 0) { if (aw <= 0) return null; w *= aw / altDen[s]; }
    }
    return w / cellCnt[key(c, s, a)];
  });
}

// Pure model for the exact-mix queue (sliced by tests/reader_dist): instead
// of drawing each question at random by weight, the scope takes turns at
// every level of the taxonomy. leaves[i] = { path, w, rows } — path is
// [cat, sub] or [cat, sub, subtype], w the leaf's share (any scale), rows
// already in play order. Each level runs stride scheduling over its
// children: the lowest pass goes next, then advances by 1 / share. Ties are
// broken at random but never by repeating the child that just went, so
// equal-weight siblings rotate in a freshly shuffled order each round — two
// of them strictly alternate — and unequal ones stay within a question of
// their shares. An exhausted child is skipped and its turns fall to its
// siblings.
function balancedOrder(leaves, rnd = Math.random) {
  const mk = () => ({ kids: new Map(), w: 0, n: 0, pass: 0, last: null, rows: null, i: 0 });
  const root = mk();
  for (const lf of leaves) {
    if (!(lf.w > 0) || !lf.rows.length) continue;
    let node = root;
    node.n += lf.rows.length;
    for (const name of lf.path) {
      let k = node.kids.get(name);
      if (!k) { k = mk(); node.kids.set(name, k); }
      k.w += lf.w; k.n += lf.rows.length;
      node = k;
    }
    node.rows = (node.rows || []).concat(lf.rows);
  }
  const out = [];
  while (root.n > 0) {
    let node = root;
    while (!node.rows) {
      node.n--;
      let lo = Infinity;
      for (const k of node.kids.values()) if (k.n > 0 && k.pass < lo) lo = k.pass;
      // shares are float sums, so "equal" passes differ in the last bits
      let tied = [];
      for (const k of node.kids.values()) if (k.n > 0 && k.pass - lo <= 1e-9 * (1 + lo)) tied.push(k);
      if (tied.length > 1) tied = tied.filter(k => k !== node.last);
      const best = tied[Math.floor(rnd() * tied.length)];
      best.pass += 1 / best.w;
      node.last = best;
      node = best;
    }
    node.n--;
    out.push(node.rows[node.i++]);
  }
  return out;
}

// Branches the scope picks explicitly, which distribution sampling keeps
// alive even at zero weight: the picked categories, and the subcategories
// and subtypes left on inside a category that has something switched off.
function distPicks() {
  const subs = new Set(), subsubs = new Set();
  for (const c of filters.cats) {
    const cs = catSubs(c), ca = catAlts(c);
    if (!cs.some(s => filters.subsOff.has(s)) && !ca.some(a => filters.altsOff.has(a))) continue;
    for (const s of cs) if (!filters.subsOff.has(s)) subs.add(s);
    for (const a of ca) if (!filters.altsOff.has(a)) subsubs.add(a);
  }
  return { cats: filters.cats, subs, subsubs };
}
// Set mode's play order (pure; sliced by tests): packet order, the
// tossups you haven't played or heard first, then the rest, so play picks
// up where you left off and starts over once the range is done.
// rows = catalog rows; T = catalog tossups; seen = ids played or heard.
function setOrder(rows, T, seen) {
  const ord = rows.slice().sort((a, b) => (T.packet[a] - T.packet[b]) || (T.number[a] - T.number[b]));
  const fresh = ord.filter(r => !seen.has(T.id[r]));
  return { queue: fresh.concat(ord.filter(r => seen.has(T.id[r]))), fresh: fresh.length };
}
// List mode's play order (pure; sliced by tests): the tossups not yet played
// or heard first, each part shuffled. rows = catalog rows; T = catalog
// tossups; seen = ids played or heard; rand = Math.random (injectable).
function listOrder(rows, T, seen, rand) {
  rand = rand || Math.random;
  const shuffle = a => { for (let i = a.length - 1; i > 0; i--) { const j = Math.floor(rand() * (i + 1)); [a[i], a[j]] = [a[j], a[i]]; } return a; };
  const fresh = shuffle(rows.filter(r => !seen.has(T.id[r])));
  return { queue: fresh.concat(shuffle(rows.filter(r => seen.has(T.id[r])))), fresh: fresh.length };
}
// Pasted text -> a list: every 24-hex qbreader id in order, once; a first
// line "# Name" names it (the file cards_to_questions.py writes).
// A "# except" line makes it a complement list: play everything else in scope.
const EXCEPT_LINE = /^\s*#\s*(except|exclude)\s*$/i;
function parseListText(text) {
  const t = String(text || '');
  const lines = t.split(/\r?\n/);
  const exclude = lines.some(l => EXCEPT_LINE.test(l));
  const nameLine = lines.find(l => /^\s*#\s*\S/.test(l) && !EXCEPT_LINE.test(l));
  const ids = [...new Set((t.match(/\b[0-9a-f]{24}\b/g) || []))];
  return { name: nameLine && ids.length ? nameLine.replace(/^\s*#\s*/, '').trim().slice(0, 80) : null, ids,
           exclude: exclude && ids.length > 0 };
}
let SET_FRESH = 0;          // unplayed rows at the head of a set-mode queue
let setDoneShown = false;   // the "set finished" card was shown for this queue
function rebuildQueue() {
  const rows = candidateRows();
  const T = CAT.tossups;
  setDoneShown = false;
  if (LIST_ROWS && !listPick.exclude) {
    queue = listOrder(rows, T, seenIds()).queue; qpos = -1;
    return;
  }
  if (SET_IDX != null) {
    const o = setOrder(rows, T, seenIds());
    queue = o.queue; SET_FRESH = o.fresh; qpos = -1;
    return;
  }
  if (settings.drill && LOG.length) {
    // focus 0 (broad) .. 1 (targeted): morphs the drive blend and the
    // sampling temperature together.
    const M = masteryModel();
    const f = settings.focus / 100;
    const tau = 2.5 - f * 2.1;
    const mix = { wDue: 1.0 - 0.6 * f, wWeak: 0.3 + 1.2 * f, wNew: 0.2 + 0.8 * (1 - f) };
    queue = rows.map(r => {
      const w = Math.pow(drillWeight(r, M, mix), 1 / tau);
      return [Math.pow(Math.random(), 1 / w), r];
    }).sort((a, b) => b[0] - a[0]).map(x => x[1]);
  } else if (settings.useDist) {
    // qbreader-style distribution sampling: category shares follow
    // settings.dist (default = standard quizbowl mix), and each category's
    // share splits across its subcategories — and their subtypes, for
    // subtype-bearing subs — by settings.distSub (untouched levels split
    // evenly). distWeights normalizes over what's actually in scope and
    // keeps explicitly picked branches alive at zero weight; a mild
    // unseen-first preference on top. With settings.exactDist the same
    // shares take strict turns (balancedOrder) instead of being sampled.
    if (!SUBTYPED_SUBS) computeSubtypedSubs();
    const seen = seenIds();
    const cells = [], cellRow = [];
    for (const r of rows) {
      const c = catName(T.category[r]); if (!c) continue;
      const s = subName(T.subcategory[r]) || '';
      const a = altName(T.alternate_subcategory[r]) || '';
      cells.push({ c, s, a });
      cellRow.push(r);
    }
    const ws = distWeights(cells, {
      dist: settings.dist, distSub: settings.distSub, subtyped: SUBTYPED_SUBS, picked: distPicks(),
    });
    if (settings.exactDist) {
      const leaves = new Map();
      for (let i = 0; i < ws.length; i++) {
        if (ws[i] == null) continue;
        const { c, s, a } = cells[i];
        const path = SUBTYPED_SUBS.has(s) ? [c, s, a] : [c, s];
        const k = path.join('\x00');
        let lf = leaves.get(k);
        if (!lf) { lf = { path, w: 0, rows: [] }; leaves.set(k, lf); }
        lf.w += ws[i];
        // same mild unseen-first preference, applied within the leaf
        lf.rows.push([Math.pow(Math.random(), seen.has(T.id[cellRow[i]]) ? 2 : 1), cellRow[i]]);
      }
      for (const lf of leaves.values()) lf.rows = lf.rows.sort((a, b) => b[0] - a[0]).map(x => x[1]);
      queue = balancedOrder([...leaves.values()]);
    } else {
      const scored = [];
      for (let i = 0; i < ws.length; i++) {
        if (ws[i] == null) continue;
        const w = ws[i] * (seen.has(T.id[cellRow[i]]) ? 0.5 : 1);
        scored.push([Math.pow(Math.random(), 1 / w), cellRow[i]]);
      }
      queue = scored.sort((a, b) => b[0] - a[0]).map(x => x[1]);
    }
  } else {
    const seen = seenIds();
    const shuffle = a => { for (let i = a.length - 1; i > 0; i--) { const j = Math.floor(Math.random() * (i + 1)); [a[i], a[j]] = [a[j], a[i]]; } return a; };
    const unseen = [], done = [];
    for (const r of rows) (seen.has(T.id[r]) ? done : unseen).push(r);
    queue = shuffle(unseen).concat(shuffle(done));
  }
  qpos = -1;
}

/* ---------- reading engine ---------- */
function setStatus(cls, text) { const s = $('m-status'); s.className = 'status ' + cls; s.textContent = text; }
function msPerWord() { return 60000 / settings.wpm; }

function loadNext() {
  if (!CAT) return;   // Start pressed before the catalog loads
  if (room) { roomNext(); return; }   // anyone in a room can move it on
  clearTimers();
  pushHistory();          // stash the question we're leaving for later review
  qpos++;
  // Set mode: every unplayed tossup in the range is done — say so once
  // before carrying on into the ones already played.
  if (SET_IDX != null && !setDoneShown && SET_FRESH > 0 && qpos === SET_FRESH) {
    setDoneShown = true;
    qpos--; cur = null;
    showSetDone();
    phase = 'idle'; updateButtons(); return;
  }
  if (qpos >= queue.length) {
    $('qtext').innerHTML = '<div class="empty">No more questions in this scope. Widen the filters, or clear your history in My stats to replay.</div>';
    phase = 'idle'; updateButtons(); return;
  }
  const r = queue[qpos];
  const T = CAT.tossups;
  phase = 'loading';
  $('qtext').innerHTML = '<div class="empty">Loading&hellip;</div>';
  $('answerrow').classList.remove('show');
  $('judge').classList.remove('show');
  $('wikibox').classList.remove('show');
  $('selfgrade').style.display = 'none';
  $('timerfill').style.width = '0%';
  $('taplookup').style.display = 'none';
  setProgress(0);
  setStatus('', '');
  updateButtons();
  const myPos = qpos;
  shardFor(T.set[r]).then(docs => {
    if (qpos !== myPos || phase !== 'loading') return;  // user moved on
    const doc = docs.get(T.id[r]);
    if (!doc) { loadNext(); return; }
    // Older catalog without the notation column: apply the score-mode
    // restriction client-side once the text is here (same detection).
    if (scoreModeOn() && !T.notation
        && !scoreMask(splitSentences(doc.question_sanitized || doc.question || '')).some(Boolean)) {
      loadNext(); return;
    }
    startQuestion(r, doc);
    prefetchNext();
  }).catch(err => {
    if (qpos !== myPos) return;
    phase = 'idle'; updateButtons();
    $('qtext').innerHTML = qdataErrorHtml(err);
  });
}

/* ---------- set mode: the set picker, packet grid, progress ----------
   Progress counts every play of a question, however it came up (set mode,
   random play, a room): the latest LOG row per question id, plus questions
   heard in a room without buzzing. */
// Question id -> 'P' power | 'C' correct | 'W' neg | 'D' dead | 'H' heard
// (pure; sliced by tests). log/heard oldest first, so the last row wins.
function playedCodes(log, heard) {
  const m = new Map();
  for (const h of heard) m.set(h.id, 'H');
  for (const r of log) m.set(r.id, r.res === 'C' ? (r.pow ? 'P' : 'C') : r.res === 'W' ? 'W' : 'D');
  return m;
}
let SET_ROWS = null;   // set index -> its catalog rows in packet order
function setRows(si) {
  if (!SET_ROWS) {
    const T = CAT.tossups;
    SET_ROWS = new Map();
    for (let r = 0; r < T.id.length; r++) {
      let a = SET_ROWS.get(T.set[r]);
      if (!a) { a = []; SET_ROWS.set(T.set[r], a); }
      a.push(r);
    }
    for (const a of SET_ROWS.values())
      a.sort((x, y) => (T.packet[x] - T.packet[y]) || (T.number[x] - T.number[y]));
  }
  return SET_ROWS.get(si) || [];
}
function setPackets(si) {
  const T = CAT.tossups;
  return [...new Set(setRows(si).map(r => T.packet[r]))].sort((a, b) => a - b);
}
// Played / right / answered counts per set index, from a playedCodes map.
function setTallies(pm) {
  const out = new Map(), T = CAT.tossups;
  for (const [id, code] of pm) {
    const r = ID2ROW.get(id); if (r == null) continue;
    let t = out.get(T.set[r]);
    if (!t) { t = { played: 0, right: 0, ans: 0, neg: 0 }; out.set(T.set[r], t); }
    t.played++;
    if (code !== 'H') t.ans++;
    if (code === 'P' || code === 'C') t.right++;
    if (code === 'W') t.neg++;
  }
  return out;
}
const fold = s => String(s).normalize('NFKD').replace(/[̀-ͯ]/g, '').toLowerCase();
const CODE_WORD = { P: 'power', C: 'correct', W: 'neg', D: 'dead', H: 'heard' };
// One row per packet, one square per tossup in packet order. Packets
// outside from..to are dimmed.
function setMapHtml(si, from, to, big) {
  const T = CAT.tossups, pm = playedCodes(LOG, HEARD_LOG);
  const byP = new Map();
  for (const r of setRows(si)) {
    let a = byP.get(T.packet[r]);
    if (!a) { a = []; byP.set(T.packet[r], a); }
    a.push(r);
  }
  let h = '<div class="pmap' + (big ? ' big' : '') + '">';
  for (const [p, rs] of byP) {
    const out = (from != null && p < from) || (to != null && p > to);
    let played = 0, sq = '';
    for (const r of rs) {
      const code = pm.get(T.id[r]);
      if (code) played++;
      sq += '<i class="r' + (code || '0') + '" title="Packet ' + p + ' · tossup ' + T.number[r]
        + (code ? ' · ' + CODE_WORD[code] : '') + '"></i>';
    }
    h += '<div class="prow' + (out ? ' out' : '') + '"><span class="pn">' + p + '</span><span class="sq">' + sq + '</span>'
      + '<span class="pc">' + (played === rs.length ? 'done' : played ? played + '/' + rs.length : '') + '</span></div>';
  }
  h += '<div class="plegend">' + ['P', 'C', 'W', 'D'].map(c => '<span><i class="r' + c + '"></i>' + CODE_WORD[c] + '</span>').join('')
    + '<span><i class="r0"></i>unplayed</span></div>';
  return h + '</div>';
}
function renderSetList() {
  const q = fold($('setq').value.trim()).split(/\s+/).filter(Boolean);
  const tal = setTallies(playedCodes(LOG, HEARD_LOG));
  const sets = CAT.sets.map((s, i) => [s, i])
    .filter(([s]) => { const n = fold(s.name); return q.every(t => n.includes(t)); })
    .sort((a, b) => (b[0].year || 0) - (a[0].year || 0) || a[0].name.localeCompare(b[0].name));
  let h = '', year = null;
  for (const [s, i] of sets) {
    if (s.year !== year) { year = s.year; h += '<div class="setyear">' + (year || 'Undated') + '</div>'; }
    const n = setRows(i).length, t = tal.get(i);
    const prog = t ? '<b>' + (t.played >= n ? 'Done' : t.played + '/' + n) + '</b>'
      + (t.ans ? '<br>' + Math.round(t.right / t.ans * 100) + '%' : '') : '';
    const nm = year ? s.name.replace(new RegExp('^' + year + '\\s+'), '') : s.name;
    h += '<button type="button" class="setrow' + (i === SET_IDX ? ' on' : '') + '" data-i="' + i + '">'
      + '<span class="nm">' + esc(nm) + '</span><span class="prog">' + prog + '</span>'
      + '<span class="meta">Diff ' + s.difficulty + ' · ' + s.packets + ' packets · ' + n + ' tossups</span></button>';
  }
  $('setlist').innerHTML = h || '<div class="chint">No sets match.</div>';
}
function renderSetPop() {
  if (!CAT) return;
  refreshBranchScopes();
  $('setq').placeholder = 'Search ' + CAT.sets.length + ' sets';
  renderSetList();
  const box = $('setdetail');
  if (SET_IDX == null) { box.hidden = true; return; }
  box.hidden = false;
  const ps = setPackets(SET_IDX);
  const from = setPick.from != null ? setPick.from : ps[0], to = setPick.to != null ? setPick.to : ps[ps.length - 1];
  const opts = v => ps.map(p => '<option' + (p === v ? ' selected' : '') + '>' + p + '</option>').join('');
  $('pfrom').innerHTML = opts(from);
  $('pto').innerHTML = opts(to);
  $('setmap').innerHTML = setMapHtml(SET_IDX, from, to);
  const t = setTallies(playedCodes(LOG, HEARD_LOG)).get(SET_IDX), n = setRows(SET_IDX).length;
  $('setfoot').textContent = (t ? t.played : 0) + ' of ' + n + ' played'
    + (t && t.ans ? ' · ' + Math.round(t.right / t.ans * 100) + '%' : '');
}
function pickSet(i) {
  if (i == null) { setPick.slug = null; setPick.from = setPick.to = null; }
  else {
    setPick.slug = CAT.sets[i].slug; setPick.from = setPick.to = null;
    // A set replaces a play-these list; an except list stays ("this set minus my cards").
    if (!listPick.exclude) { listPick.name = null; listPick.ids = []; }
  }
  onFilter();
  renderSetPop();
}
// List popover: the paste box and what the current list holds.
function renderListPop() {
  if (!CAT) return;
  refreshBranchScopes();
  const foot = $('listfoot');
  if (!LIST_ROWS) { foot.textContent = 'No list playing.'; return; }
  const seen = seenIds(), T = CAT.tossups;
  if (listPick.exclude) {
    // Complement: what's left of the current scope once the list is taken out.
    const left = candidateRows();
    let played = 0; for (const r of left) if (seen.has(T.id[r])) played++;
    foot.textContent = 'Except ' + (listPick.name || 'list') + ': skipping ' + LIST_ROWS.size + ' tossups · '
      + left.length + ' left in this scope · ' + played + ' played';
    return;
  }
  const rows = [...LIST_ROWS].filter(r => rowInScope(r, 'all'));
  let played = 0; for (const r of rows) if (seen.has(T.id[r])) played++;
  const missing = listPick.ids.length - LIST_ROWS.size;
  // With a difficulty filter on, say how much of the list it keeps.
  const kept = rows.length < LIST_ROWS.size ? rows.length + ' of ' + LIST_ROWS.size : String(LIST_ROWS.size);
  foot.textContent = (listPick.name ? listPick.name + ': ' : '') + kept + ' tossups · ' + played + ' played'
    + (missing ? ' · ' + missing + ' not in the reader' : '');
}
// text = pasted ids (null clears the list). A play-these list leaves set mode;
// an except list keeps it.
function pickList(text) {
  const l = text == null ? { name: null, ids: [] } : parseListText(text);
  if (text != null && !l.ids.length) { $('listfoot').textContent = 'No question ids found in that text.'; return; }
  listPick.name = l.name; listPick.ids = l.ids; listPick.exclude = !!l.exclude;
  if (l.ids.length && !l.exclude) { setPick.slug = null; setPick.from = setPick.to = null; }
  onFilter();
  renderListPop();
  if (phase === 'idle' && !room) $('qtext').innerHTML = '<div class="empty">' + queueSize().toLocaleString()
    + ' questions in scope. Press <b>Start</b> (or tap here).</div>';
  if (l.ids.length && POPS.list && POPS.list.isOpen()) POPS.list.close();
}
// which = the end that changed; a crossed range moves the other end with it.
function setRange(from, to, which) {
  if (from > to) { if (which === 'from') to = from; else from = to; }
  setPick.from = from; setPick.to = to;
  onFilter();
}
// Stats scoped to one set.
function statsForSet(si) {
  for (const f of DIM_ORDER) statsScope[f].clear();
  statsScope.set.add(CAT.sets[si].name);
  if (POPS.set && POPS.set.isOpen()) POPS.set.close();
  showView('stats');
}
// Shown once every unplayed tossup in the range has been played; Next
// carries on into the ones already played.
function showSetDone() {
  const si = SET_IDX, s = CAT.sets[si], T = CAT.tossups, pm = playedCodes(LOG, HEARD_LOG);
  const rows = candidateRows();
  let played = 0, ans = 0, right = 0, neg = 0;
  for (const r of rows) {
    const c = pm.get(T.id[r]); if (!c) continue;
    played++;
    if (c !== 'H') ans++;
    if (c === 'P' || c === 'C') right++;
    if (c === 'W') neg++;
  }
  $('qtext').innerHTML = '<div class="setdone"><div class="t">' + esc(s.name) + ' finished</div>'
    + '<div class="s">' + played + ' of ' + rows.length + ' played'
    + (ans ? ' · ' + Math.round(right / ans * 100) + '% · ' + Math.round(neg / ans * 100) + '% negs' : '') + '</div>'
    + '<div class="row"><button type="button" class="btn primary" data-act="setstats">Stats for this set</button>'
    + '<button type="button" class="btn" data-act="setpick">Pick another set</button></div></div>';
  setProgress(1);
  setStatus('', '');
}

function prefetchNext() {
  const nxt = queue[qpos + 1];
  if (nxt == null) return;
  shardFor(CAT.tossups.set[nxt]).catch(() => {});
  if (audioMode()) prefetchAudio(CAT.tossups.id[nxt]);   // warm next audio while this one plays
}

// opts (rooms): {room: true, sent, voice} — the host's reading settings
// replace this device's, and the room clock (roomFrame) drives the reveal
// instead of scheduleStep/playAudio.
function startQuestion(r, doc, opts) {
  opts = opts || {};
  cur = questionSnap(r, doc, opts);
  wordIdx = 0; buzzAt = null;
  if (cur.voice) cur.mapReady = attachSidecar();
  const q = cur.q;
  $('m-set').textContent = q.setName;
  $('m-src').textContent = srcLine(q);
  $('m-diff').textContent = 'difficulty ' + q.d;
  $('m-cat').textContent = q.cat + (q.sub && q.sub !== q.cat ? ' · ' + q.sub : '')
    + (q.subsub ? ' · ' + q.subsub : '');
  if (opts.room) return;
  phase = 'reading';
  renderQText();
  setStatus('reading', cur.voice ? 'Reading aloud' : 'Reading');
  updateButtons();
  if (cur.voice) playAudio(); else scheduleStep();
}

// The question object a reading works from (cur's shape), built without
// touching the page: startQuestion's, a room's prefetch report, and the
// cards of room questions played before you joined.
function questionSnap(r, doc, opts) {
  opts = opts || {};
  const T = CAT.tossups;
  const set = CAT.sets[T.set[r]];
  const q = {
    id: doc._id,
    text: doc.question_sanitized || doc.question,
    a: doc.answer || doc.answer_sanitized,
    as: doc.answer_sanitized || doc.answer,
    cat: doc.category || catName(T.category[r]) || '',
    sub: doc.subcategory || subName(T.subcategory[r]) || '',
    subsub: doc.alternate_subcategory || altName(T.alternate_subcategory[r]) || '',
    d: T.difficulty[r], setName: set.name, year: set.year,
    slug: ID2SLUG.get(doc._id) || null,
    pkt: doc.packet && typeof doc.packet === 'object' ? doc.packet : null,
    num: typeof doc.number === 'number' ? doc.number : null,
    sectionId: (T.section && T.section[r] >= 0) ? T.section[r] : -1,
    section: (T.section && T.section[r] >= 0 && CAT.section_values[T.section[r]])
      ? CAT.section_values[T.section[r]][1] : null,
  };
  // Rooms read full or last-n only: score mode's interleaved hidden runs
  // don't map onto the room's shared unit clock or its live buzz marks.
  const nSent = opts.room ? (typeof opts.sent === 'number' ? opts.sent : 0)
    : (opts.sent != null ? opts.sent : settings.sent);
  const plan = readingPlan(q.text, nSent, settings.scoreGiveaway);
  const { units, skipWords, startSent, sents } = plan;
  // dispWords spans the WHOLE question (skipped sentences first) because the
  // audio does too — the sidecar map is expressed in those indexes. (Only
  // prefix trims reach audio: voice is disabled in score mode, whose hidden
  // spans are interleaved and would need multi-seek.)
  const dispWords = sents.join(' ').split(/\s+/).filter(Boolean);
  return { q, plan, units, skipWords, startSent, sents, slow: slowSpans(units.map(u => u.t)), showSkipped: false, openSegs: new Set(), prompted: false, userRaw: null,
    firstBuzzAt: null, negged: false, lateCorrect: false,
    dispWords, unitStarts: wordUnitStarts(units), audioMap: null, mapReady: null, audioStart: 0,
    sent: nSent, room: !!opts.room,
    voice: (opts.voice != null ? opts.voice : settings.voice) && voiceAvailable() && plan.mode !== 'score' };
}

// "· Packet 4 (Berkeley A + OSU A) · Tossup 9" after the set name.
function srcLine(q) {
  const bits = [];
  if (q.pkt && q.pkt.number != null) {
    const nm = String(q.pkt.name || '').trim();
    const plain = !nm || /^(packet|round)?\s*#?\s*\d+$/i.test(nm);
    bits.push('Packet ' + q.pkt.number + (plain ? '' : ' (' + nm + ')'));
  } else if (q.pkt && q.pkt.name) bits.push(String(q.pkt.name));
  if (q.num != null) bits.push('Tossup ' + q.num);
  return bits.length ? ' · ' + bits.join(' · ') : '';
}

function scheduleStep() {
  const f = (cur.slow.has(wordIdx) || cur.slow.has(wordIdx + 1)) ? SLOW_FACTOR : 1;
  tick = setTimeout(step, msPerWord() * f);
}
function step() {
  tick = null;
  wordIdx++;
  renderQText();
  if (wordIdx >= cur.units.length) { startGrace(); return; }
  scheduleStep();
}

function startGrace() {
  setStatus('reading', 'Buzz window');
  const ms = 5000; const t0 = performance.now();
  graceAnim = setInterval(() => { $('timerfill').style.width = Math.min(100, (performance.now() - t0) / ms * 100) + '%'; }, 100);
  graceTimer = setTimeout(goDead, ms);
}
function goDead() {
  clearTimers();
  const res = cur.negged ? 'W' : 'D';   // an unrecovered multibuzz neg is still a neg
  cur.res = res;
  record(res);
  phase = 'done';
  setStatus('dead', cur.negged ? 'Dead, neg recorded' : 'Dead, no buzz');
  showJudge(cur.negged ? 'W' : null);
  updateButtons();
}

const markHtml = m => '<span class="buzzmark' + (m.cls ? ' ' + m.cls : '') + '">' + esc(m.label) + '</span>';
function skiptoggleHtml(c) {
  const n = c.startSent;
  return '<button class="skiptoggle">'
    + (c.showSkipped ? '▾ hide ' : '▸ show ') + n + ' earlier sentence' + (n > 1 ? 's' : '')
    + '</button><br>';
}
// The buzz marks for a finished question, qbreader-style: every buzz where
// it fell, green when it was right and red when it was wrong (named, in a
// room). `until` = where the deciding buzz cut the reading off; the text
// after it was never heard and shows muted.
function marksFor(c, bAt) {
  const f = c.roomFinal;
  if (f) {
    const marks = f.buzzes.filter(b => b.res).map(b => ({ u: b.u, cls: b.res === 'C' ? 'ok' : 'neg',
      label: b.name === f.me ? 'You' : b.name }));
    const win = f.buzzes.find(b => b.res === 'C');
    return { marks, until: win ? win.u : null };
  }
  if (bAt == null) return { marks: [], until: null };
  const res = c.res;
  return { marks: [{ u: bAt, cls: res === 'C' ? 'ok' : res === 'W' ? 'neg' : '', label: 'Buzz' }], until: bAt };
}
// A finished question's text: each sentence a clue-lookup tap target
// (indices match the corpus search index — same splitter both sides), the
// buzz marks where they fell, and the never-heard text muted. Shared by
// the live card and the previous-question cards.
function doneTextHtml(c, bAt) {
  let html = '';
  const clueBody = t => esc(t).replace(/\(\*\)/g, '<span class="powermark">(*)</span>');
  if (c.startSent > 0) {
    html += skiptoggleHtml(c);
    if (c.showSkipped) html += '<span class="skipped">'
      + c.sents.slice(0, c.startSent).map((s, i) =>
        '<span class="clue-s" data-si="' + i + '" title="tap to look up this clue">'
        + clueBody(s) + '</span>').join(' ')
      + '</span> ';
  }
  // Unit index -> char offset into the read text; the units reconstruct it
  // exactly, so a mark lands mid-sentence where the buzz fell.
  const off = [0];
  for (let i = 0; i < c.units.length; i++) off.push(off[i] + (i ? c.units[i].sep.length : 0) + c.units[i].t.length);
  const { marks, until } = marksFor(c, bAt);
  const at = marks.map(m => ({ m, ch: off[Math.min(m.u, c.units.length)] }));
  const untilCh = until != null ? off[Math.min(until, c.units.length)] : null;
  html += at.filter(x => x.ch === 0).map(x => markHtml(x.m) + ' ').join('');
  let pos = 0;
  c.sents.slice(c.startSent).forEach((sent, j) => {
    const start = pos, end = pos + sent.length;
    const cuts = [...new Set(at.filter(x => x.ch > start && x.ch <= end).map(x => x.ch)
      .concat(untilCh != null && untilCh > start && untilCh < end ? [untilCh] : []))].sort((a, b) => a - b);
    const piece = (a, b) => {
      if (b <= a) return '';
      const t = clueBody(sent.slice(a - start, b - start));
      return untilCh != null && a >= untilCh ? '<span class="unheard">' + t + '</span>' : t;
    };
    let body = '', p = start;
    for (const ch of cuts) {
      body += piece(p, ch);
      for (const x of at) if (x.ch === ch) body += ' ' + markHtml(x.m);
      p = ch;
    }
    body += piece(p, end);
    html += (j ? ' ' : '') + '<span class="clue-s" data-si="' + (c.startSent + j)
      + '" title="tap to look up this clue">' + body + '</span>';
    pos = end + 1;
  });
  return html;
}
function renderQText() {
  if (!cur) return;
  const el = $('qtext');
  // Voice mode hides the text until the question resolves — hearing it and
  // reading it at once would defeat the point.
  if (cur.voice && phase !== 'done') {
    el.innerHTML = '<div class="empty">&#128266; Reading aloud. The text appears when the question ends.</div>';
    return;
  }
  if (cur.plan.mode === 'score') { renderQTextScore(el); return; }
  if (phase === 'done') {
    el.innerHTML = doneTextHtml(cur, buzzAt);
    setProgress(buzzAt != null ? buzzAt / Math.max(1, cur.units.length) : 1);
    return;
  }
  let html = '';
  if (cur.startSent > 0) {
    html += skiptoggleHtml(cur);
    if (cur.showSkipped) html += '<span class="skipped">' + esc(cur.sents.slice(0, cur.startSent).join(' ')) + '</span> ';
  }
  const U = cur.units;
  const upto = wordIdx;
  const mark = t => t === '(*)' ? '<span class="powermark">(*)</span>' : esc(t);
  const marks = cur.room ? (cur.liveMarks || []) : (buzzAt != null ? [{ u: buzzAt, cls: 'live', label: 'Buzz' }] : []);
  let readHtml = marks.filter(m => m.u === 0).map(m => markHtml(m) + ' ').join('');
  for (let i = 0; i < upto; i++) {
    readHtml += (i ? U[i].sep : '') + mark(U[i].t);
    for (const m of marks) if (m.u === i + 1) readHtml += ' ' + markHtml(m);
  }
  // caret at the reading edge while the text is still coming
  if ((phase === 'reading' || phase === 'paused') && upto < U.length) readHtml += '<span class="caret"></span>';
  html += readHtml;
  el.innerHTML = html;
  setProgress(upto / Math.max(1, U.length));
}
// Thin reading-progress line under the question meta.
function setProgress(f) {
  const el = $('qprogfill');
  if (el) el.style.width = Math.round(Math.max(0, Math.min(1, f)) * 1000) / 10 + '%';
}

/* Score-clue mode rendering: the question is a sequence of read sentences
   (notation, plus the giveaway when enabled) and hidden runs. Hidden runs
   collapse to dashed pills — tappable to peek, like last-n's
   earlier-sentences toggle, but inline and per-gap because the gaps are
   interleaved. During reading a pill appears when the reveal reaches it;
   in review (phase 'done') hidden clues render dimmed inline instead,
   still tappable for clue lookup. Notation sentences carry a ♪ tint and
   their note runs (cur.slow — the same units the pacing slows down for)
   are highlighted. */
function renderQTextScore(el) {
  const plan = cur.plan, S = plan.sentInfo, U = plan.units;
  const done = phase === 'done';
  const clueBody = t => esc(t).replace(/\(\*\)/g, '<span class="powermark">(*)</span>');
  // Buzz position as a char offset into the read text — the units
  // reconstruct it exactly, same as the legacy done path.
  let buzzChar = null;
  if (done && buzzAt != null) {
    let s = '';
    for (let i = 0; i < buzzAt; i++) s += (i ? U[i].sep : '') + U[i].t;
    buzzChar = s.length;
  }
  let html = buzzAt === 0 ? '<span class="buzzmark">●</span> ' : '';
  for (let i = 0; i < S.length; ) {
    if (S[i].hidden) {
      let j = i; while (j < S.length && S[j].hidden) j++;
      const n = j - i;
      if (done) {
        html += '<span class="skipped">';
        for (let k = i; k < j; k++)
          html += (k > i ? ' ' : '') + '<span class="clue-s" data-si="' + k
            + '" title="tap to look up this clue">' + clueBody(plan.sents[k]) + '</span>';
        html += '</span> ';
      } else {
        // Read units revealed before this gap; the pill appears once the
        // reveal reaches it (a leading gap shows immediately).
        const uAt = j < S.length ? S[j].u0 : U.length;
        if (wordIdx >= uAt) {
          const open = cur.openSegs.has(i);
          html += '<button class="skiptoggle segtoggle" data-seg="' + i + '">'
            + (open ? '▾ hide ' : '▸ ') + n + ' clue' + (n > 1 ? 's' : '')
            + (open ? '' : ' hidden · no notation') + '</button> ';
          if (open) {
            let t = '';
            for (let k = i; k < j; k++) t += (k > i ? ' ' : '') + plan.sents[k];
            html += '<span class="skipped">' + esc(t) + '</span> ';
          }
        }
      }
      i = j;
      continue;
    }
    const info = S[i];
    const isScore = plan.scoreSent && plan.scoreSent[i];
    if (done) {
      const start = info.charStart, end = start + plan.sents[i].length;
      let body;
      if (buzzChar != null && buzzChar > start && buzzChar <= end) {
        body = clueBody(plan.sents[i].slice(0, buzzChar - start))
          + ' <span class="buzzmark">●</span>' + clueBody(plan.sents[i].slice(buzzChar - start));
      } else body = clueBody(plan.sents[i]);
      html += '<span class="clue-s' + (isScore ? ' scoresent' : '') + '" data-si="' + i
        + '" title="tap to look up this clue">'
        + (isScore ? '<span class="scoremark">♪ </span>' : '') + body + '</span> ';
    } else {
      if (wordIdx <= info.u0) break;    // the reveal hasn't reached this sentence
      const upto = Math.min(wordIdx, info.u1);
      let body = '';
      for (let u = info.u0; u < upto; u++) {
        const t = U[u].t;
        const tok = t === '(*)' ? '<span class="powermark">(*)</span>'
          : cur.slow.has(u) ? '<span class="noterun">' + esc(t) + '</span>' : esc(t);
        body += (u > info.u0 ? U[u].sep : '') + tok;
        if (buzzAt != null && u === buzzAt - 1) body += ' <span class="buzzmark">●</span>';
      }
      html += '<span' + (isScore ? ' class="scoresent"' : '') + '>'
        + (isScore ? '<span class="scoremark">♪ </span>' : '') + body + '</span> ';
    }
    i++;
  }
  el.innerHTML = html;
}

// Timers only — buzz() uses this so a multibuzz resume can continue the
// audio from the buzz point instead of restarting a torn-down element.
function clearTicks() {
  if (tick) { clearTimeout(tick); tick = null; }
  if (graceTimer) { clearTimeout(graceTimer); graceTimer = null; }
  if (graceAnim) { clearInterval(graceAnim); graceAnim = null; }
}
function clearTimers() {
  clearTicks();
  stopAudio();
}

/* ---------- voice reading (pre-generated Chatterbox audio) ----------
   When "Read aloud" is on, the question plays from a pre-generated Opus file
   on the audio host instead of being shown — the text stays hidden until the
   question resolves (guard in renderQText), like a moderator reading to you.
   The queue is RESTRICTED to questions that have audio (audioMode gate in
   rowInScope), so a question that plays always has a file. Buzz depth comes
   from the file's {qid}.json sidecar (see the mapping block below) — the exact
   word the voice had reached — falling back to currentTime/duration only when
   the sidecar is unavailable. The <audio> element's native pause/resume is
   reliable (unlike Web Speech), so pause just pauses. */
const AUDIO_BASE = 'https://huggingface.co/datasets/uild42/qb-audio/resolve/main';
let AUDIO_HAVE = null;      // Set of qids with audio (from audio_index.json); null = not loaded
let audioLoad = null;       // in-flight manifest load promise
const audioEl = typeof Audio !== 'undefined' ? new Audio() : null;
if (audioEl) audioEl.preload = 'auto';
// Prefetched next-question audio as object URLs (qid -> blobURL, or null while
// in flight). Each opus is ~130 KB; prefetching the next question during the
// current one's ~40 s of playback hides HF's ~0.5 s resolve→CDN latency, so
// every question after the first starts instantly. LRU-evicted + revoked.
const audioCache = new Map();
const AUDIO_CACHE_MAX = 6;

function voiceAvailable() { return !!audioEl; }
function hasAudio(qid) { return !!(AUDIO_HAVE && AUDIO_HAVE.has(qid)); }
// Audio mode is only "active" (queue-filtering) once the manifest has loaded;
// until then we don't want to filter the whole queue down to nothing.
// Score-clue mode wins over voice: its hidden spans are interleaved (a
// prefix seek isn't enough), so read-aloud is disabled there and the
// audio-having queue restriction must not stack onto the notation one.
function audioMode() { return !!(settings.voice && AUDIO_HAVE) && !scoreModeOn(); }

// Load the manifest of audio-backed qids once (cached). Fetched from the audio
// host, not the R2 data plane. Idempotent; returns the in-flight promise.
function loadAudioIndex() {
  if (AUDIO_HAVE) return Promise.resolve(AUDIO_HAVE);
  if (audioLoad) return audioLoad;
  audioLoad = fetch(AUDIO_BASE + '/audio_index.json', { cache: 'no-cache' })
    .then(r => { if (!r.ok) throw new Error('HTTP ' + r.status); return r.json(); })
    .then(idx => { AUDIO_HAVE = new Set(idx.tossups || []); return AUDIO_HAVE; })
    .catch(err => { audioLoad = null; throw err; });
  return audioLoad;
}

function voiceRate() { return Math.min(2, Math.max(0.5, settings.vrate || 0.95)); }
// Shard = LAST two hex chars of the qid (ObjectId counter, uniform) — the
// timestamp prefix put every qid in one folder and hit HF's 10k/dir cap.
function audioUrl(qid) { return AUDIO_BASE + '/tossups/' + qid.slice(-2) + '/' + qid + '.opus'; }

// Warm the next question's audio into an object URL so its playback is
// instant. Dedupes in-flight, tolerates failure (falls back to network URL).
function prefetchAudio(qid) {
  if (!qid || !hasAudio(qid)) return;
  loadSidecar(qid);            // tiny; warms the audio-time -> text map too
  if (audioCache.has(qid)) return;
  audioCache.set(qid, null);   // in-flight marker (also dedupes)
  fetch(audioUrl(qid)).then(r => r.ok ? r.blob() : Promise.reject())
    .then(blob => {
      audioCache.set(qid, URL.createObjectURL(blob));
      while (audioCache.size > AUDIO_CACHE_MAX) {
        const k = audioCache.keys().next().value;
        const u = audioCache.get(k); if (typeof u === 'string') URL.revokeObjectURL(u);
        audioCache.delete(k);
      }
    })
    .catch(() => audioCache.delete(qid));
}
// The already-prefetched blob URL if ready, else the network URL.
function audioSrcFor(qid) {
  const c = audioCache.get(qid);
  return typeof c === 'string' ? c : audioUrl(qid);
}

/* ---------- sidecars: exact audio time -> text position ----------
   Every .opus has a {qid}.json sidecar: chunk [start,end] audio offsets plus
   the chunk texts (synthesis was chunk-by-chunk, so the offsets are exact),
   and after the post-run forced-alignment pass (dev/tts/align_tts.py) also
   per-word offsets ("v":2). Using it, buzz depth is the word the voice had
   actually reached rather than a currentTime/duration guess — which matters
   most for power (the (*) unit index) and for last-n-sentence mode, where the
   audio reads the WHOLE question but the reader only reveals the last n
   sentences (so the proportional estimate was systematically wrong there).

   Two coordinate systems have to meet:
     SPOKEN words — the sidecar's text: the CLEANED question, with
       pronunciation guides and moderator notes stripped, "Mrs." spoken as
       "Missus", "(*)" silent (lib/audio/ttsclean.py);
     DISPLAY words — the question as shown and counted, whose indexes drive the
       reveal-unit contract shared with the scorekeeper.
   alignSpokenToDisplay walks both monotonically: each spoken word claims the
   next display word that matches within a short lookahead (a stripped guide or
   note is a handful of display words), and when the cleaner substituted a word
   outright it just takes the cursor position. Everything in this block is pure
   (no DOM, no fetch, no globals) so tests/reader_audio exercises it directly. */
const NORM_W = s => String(s == null ? '' : s).toLowerCase().replace(/[^a-z0-9]+/g, '');
const SIDE_LOOKAHEAD = 12;   // display words a spoken word may skip over (stripped guide/note)

function alignSpokenToDisplay(spoken, disp) {
  const out = new Array(spoken.length);
  let c = 0;
  for (let i = 0; i < spoken.length; i++) {
    const sw = NORM_W(spoken[i]);
    let hit = -1;
    const stop = Math.min(disp.length, c + SIDE_LOOKAHEAD);
    for (let j = c; j < stop; j++) {
      if (sw && NORM_W(disp[j]) === sw) { hit = j; break; }
    }
    if (hit < 0) hit = Math.min(c, disp.length - 1);   // substitution: Mrs. -> Missus
    out[i] = hit;
    c = hit + 1;
  }
  return out;
}

// The spoken words with their audio times: straight from a v2 sidecar's word
// offsets, or interpolated evenly across each chunk's span for a v1 sidecar.
function spokenTimeline(side) {
  const sp = [];
  if (!side) return sp;
  if (Array.isArray(side.words) && side.words.length) {
    for (const w of side.words) {
      if (w && w.length >= 3) sp.push({ w: w[0], s: +w[1], e: +w[2] });
    }
    return sp;
  }
  const chunks = Array.isArray(side.chunks) ? side.chunks : [];
  const texts = Array.isArray(side.texts) ? side.texts : [];
  for (let k = 0; k < chunks.length; k++) {
    const ws = String(texts[k] == null ? '' : texts[k]).split(/\s+/).filter(Boolean);
    const a = +chunks[k][0], b = +chunks[k][1];
    const step = ws.length ? (b - a) / ws.length : 0;
    ws.forEach((w, n) => sp.push({ w, s: a + n * step, e: a + (n + 1) * step }));
  }
  return sp;
}

// {s, disp} for a question: spoken-word start times and the display-word index
// each spoken word lands on. null when the sidecar carries nothing usable.
function buildAudioMap(side, dispWords) {
  const sp = spokenTimeline(side);
  if (!sp.length || !dispWords || !dispWords.length) return null;
  return { s: sp.map(x => x.s), disp: alignSpokenToDisplay(sp.map(x => x.w), dispWords) };
}

// How many DISPLAY words have been heard at audio time t (counting from the
// start of the whole question, skipped sentences included).
function dispWordsHeard(map, t) {
  const s = map.s;
  let lo = 0, hi = s.length - 1, i = -1;
  while (lo <= hi) {                       // last spoken word that has started
    const mid = (lo + hi) >> 1;
    if (s[mid] <= t) { i = mid; lo = mid + 1; } else hi = mid - 1;
  }
  return i < 0 ? 0 : map.disp[i] + 1;
}

// When the voice reaches display word w — the seek target for last-n-sentence
// mode. null if no spoken word maps that far (nothing to seek to).
function audioTimeForDispWord(map, w) {
  for (let i = 0; i < map.disp.length; i++) if (map.disp[i] >= w) return map.s[i];
  return null;
}

// First reveal-unit index of each display word. buildUnits splits dash-joined
// note runs into several units and marks continuations with sep '', so a unit
// with sep ' ' is where a new display word starts.
function wordUnitStarts(units) {
  const starts = [];
  for (let i = 0; i < units.length; i++) if (i === 0 || units[i].sep === ' ') starts.push(i);
  return starts;
}

// Reveal-unit index for "heard display words", in the read portion's frame
// (skipWords display words precede it in last-n-sentence mode).
function unitIdxForDispWord(starts, unitCount, skipWords, heard) {
  const wr = heard - skipWords;
  if (wr <= 0) return 0;
  return wr >= starts.length ? unitCount : starts[wr];
}
/* ---------- end sidecar mapping ---------- */

function sidecarUrl(qid) { return AUDIO_BASE + '/tossups/' + qid.slice(-2) + '/' + qid + '.json'; }
// qid -> sidecar object, null (absent/failed), or the in-flight promise. A
// missing sidecar is cached as null so one 404 isn't refetched all session.
const sideCache = new Map();
const SIDE_CACHE_MAX = 8;
function loadSidecar(qid) {
  if (sideCache.has(qid)) {
    const v = sideCache.get(qid);
    return (v && typeof v.then === 'function') ? v : Promise.resolve(v);
  }
  const p = fetch(sidecarUrl(qid)).then(r => (r.ok ? r.json() : null)).catch(() => null)
    .then(side => {
      sideCache.set(qid, side);
      while (sideCache.size > SIDE_CACHE_MAX) sideCache.delete(sideCache.keys().next().value);
      return side;
    });
  sideCache.set(qid, p);
  return p;
}

// Attach the live question's audio map once its sidecar lands. Playback does
// not wait on this (buzz depth uses the proportional fallback until it does);
// only the last-n seek needs it, and prefetch makes it instant there.
function attachSidecar() {
  const mine = cur;
  return loadSidecar(cur.q.id).then(side => {
    if (cur !== mine) return null;
    cur.audioMap = buildAudioMap(side, cur.dispWords);
    return cur.audioMap;
  }).catch(() => null);
}

function stopAudio() {
  if (!audioEl) return;
  audioEl.onended = audioEl.ontimeupdate = audioEl.onerror = audioEl.onloadedmetadata = null;
  try { audioEl.pause(); } catch (e) {}
  audioEl.removeAttribute('src');
  try { audioEl.load(); } catch (e) {}
}

// Map the audio clock to a reveal-unit index so buzz depth/power/stats work.
// Exact via the sidecar; proportional when there is none.
function audioWordIdx() {
  const t = audioEl.currentTime;
  if (cur.audioMap) {
    return unitIdxForDispWord(cur.unitStarts, cur.units.length, cur.skipWords,
                              dispWordsHeard(cur.audioMap, t));
  }
  const d = audioEl.duration;
  if (!d || !isFinite(d)) return wordIdx;
  return Math.min(cur.units.length, Math.round(t / d * cur.units.length));
}

function playAudio() {
  stopAudio();
  const mine = cur;
  audioEl.src = audioSrcFor(cur.q.id);
  audioEl.playbackRate = voiceRate();
  try { audioEl.preservesPitch = true; } catch (e) {}
  const degrade = () => {   // file missing/failed/blocked: fall back to text reveal
    if (phase === 'reading' && cur && cur.voice) { cur.voice = false; renderQText(); updateButtons(); scheduleStep(); }
  };
  audioEl.ontimeupdate = () => {
    if (phase !== 'reading') return;
    wordIdx = audioWordIdx();
    const d = audioEl.duration;
    // The bar tracks the part being read: in last-n mode playback starts partway
    // in, so measure from the seek point, not from 0.
    if (d && isFinite(d) && d > cur.audioStart) {
      $('timerfill').style.width = Math.min(100,
        (audioEl.currentTime - cur.audioStart) / (d - cur.audioStart) * 100) + '%';
    }
  };
  audioEl.onended = () => {
    if (phase !== 'reading') return;
    wordIdx = cur.units.length; $('timerfill').style.width = '0%'; startGrace();
  };
  audioEl.onerror = degrade;
  const start = () => {
    if (cur !== mine || phase !== 'reading') return;
    // Last-n-sentence mode: the file reads the whole question, so start at the
    // first word of the read portion instead of the top.
    if (cur.startSent > 0 && cur.audioMap) {
      const t0 = audioTimeForDispWord(cur.audioMap, cur.skipWords);
      if (t0 != null && t0 > 0) {
        cur.audioStart = t0;
        const seek = () => { try { audioEl.currentTime = t0; } catch (e) {} };
        audioEl.onloadedmetadata = seek;
        if (audioEl.readyState >= 1) seek();
      }
    }
    audioEl.play().catch(degrade);
  };
  // Only the seek needs the sidecar, so only that path waits for it (the
  // sidecar is prefetched with the audio, so the wait is nil after question 1).
  if (cur.startSent > 0 && cur.mapReady) cur.mapReady.then(start, start);
  else start();
}

// Turn on audio mode: load the audio manifest, then rebuild the queue with
// the audio restriction applied. On failure, revert the toggle cleanly.
function enterAudioMode() {
  loadAudioIndex().then(() => { onFilter(); }).catch(() => {
    settings.voice = false;
    if ($('voice')) $('voice').checked = false;
    $('voicerow').style.display = 'none';
    savePrefs();
    onFilter();
    alert('Could not load the audio index. Read-aloud is unavailable.');
  });
}

/* ---------- buzz + judge ---------- */
function buzz() {
  if (phase !== 'reading' && phase !== 'paused') return;
  if (cur.voice && audioEl && audioEl.src) wordIdx = audioWordIdx();
  // Pause, don't tear down — a multibuzz neg resumes from here. Finalization
  // (judged/goDead/skip/loadNext) does the teardown.
  clearTicks();
  if (cur.voice && audioEl) { try { audioEl.pause(); } catch (e) {} }
  buzzAt = wordIdx;
  if (cur.firstBuzzAt == null) cur.firstBuzzAt = wordIdx;   // stats credit the first buzz
  phase = 'buzzed';
  setStatus('buzzed', 'Buzzed. Answer?');
  renderQText();
  $('answerrow').classList.add('show');
  $('answerinput').value = '';
  $('answerinput').focus();
  updateButtons();
}

function submitAnswer() {
  const raw = $('answerinput').value.trim();
  $('answerrow').classList.remove('show');
  const { directive, directedPrompt } = qbCheckAnswer(cur.q.a || cur.q.as || '', raw);
  if (directive === 'accept') { judged('C', raw); return; }
  // qbreader-style prompting: re-prompt as long as the checker says prompt,
  // relaying the answerline's directed-prompt text when it has one. An empty
  // resubmission concedes (reject -> wrong).
  if (directive === 'prompt') {
    cur.prompted = true;
    const hint = directedPrompt ? 'Prompt: ' + directedPrompt : 'Prompt: be more specific';
    setStatus('buzzed', hint);
    $('verdict').className = 'verdict p';
    $('verdict').innerHTML = buzzLineHtml({ badge: 'Prompt', cls: 'prompt', name: 'You', said: raw,
      note: (directedPrompt ? directedPrompt + '. ' : '') + 'Try again:' });
    $('judge').classList.add('show');
    $('answerline').innerHTML = '';
    $('selfgrade').style.display = 'none';
    $('answerrow').classList.add('show');
    $('answerinput').value = ''; $('answerinput').focus();
    return;
  }
  if (settings.multibuzz) { negContinue(raw); return; }
  judged('W', raw);
}

// Multibuzz: a wrong answer doesn't end the question — note the neg (no
// answerline reveal), then resume reading from the buzz point so the player
// can buzz again until correct or dead.
function negContinue(raw) {
  cur.negged = true;
  cur.userRaw = raw;
  $('judge').classList.remove('show');   // the prompt loop may have opened it
  setStatus('done-w', 'No, keep listening');
  // A short beat before reading resumes; phase stays 'buzzed' so Space/tap
  // are inert, and Skip's clearTimers() cancels the beat via tick.
  tick = setTimeout(resumeAfterNeg, 700);
}
function resumeAfterNeg() {
  tick = null;
  phase = 'reading';
  setStatus('reading', cur.voice ? 'Reading aloud' : 'Reading');
  renderQText();
  updateButtons();
  // A played-out audio element restarts from the top on play() — route the
  // ended case (buzz during the grace window) to a fresh grace instead.
  if (cur.voice && audioEl && audioEl.src && !audioEl.ended) audioEl.play().catch(() => {});
  else if (wordIdx >= cur.units.length) startGrace();
  else scheduleStep();
}

// auto-verdict, then let the reader override it (checking isn't perfect)
function judged(res, raw) {
  stopAudio();
  phase = 'done';
  cur.userRaw = raw;
  cur.lateCorrect = res === 'C' && cur.negged;
  const finalRes = cur.lateCorrect ? 'W' : res;   // a neg counts even if recovered
  cur.res = finalRes;
  record(finalRes);
  renderVerdict(finalRes);
  showJudge(finalRes);
  updateButtons();
}
function regrade(newRes) {
  const last = LOG[LOG.length - 1];
  if (last && last.res !== newRes) {
    last.res = newRes;
    last.pow = newRes === 'C' && poweredBuzz();
    saveLog();
  }
  if (cur) cur.res = newRes;
  renderVerdict(newRes);
  showJudge(newRes);
}

/* ---------- previous-question review: cards under the question ----------
   qbreader-style: every finished question becomes a collapsed card under
   the question (under the chat in a room), newest first. The header is the
   answer and how it went; opening it shows the text with the buzzes marked,
   the answer and its source. K (or Previous) shows/hides the last one —
   any time, even mid-question; the live question is never touched. The
   text's sentences are clue-lookup taps like a finished question's. */
const HISTORY_MAX = 50;
let histSeq = 0;
function pushHistory() {
  if (!cur) return;
  const h = { snap: cur, buzzAt, res: cur.res != null ? cur.res : null, hid: ++histSeq };
  history.push(h);
  if (history.length > HISTORY_MAX) {
    const old = history.shift();
    const el = document.getElementById('qh-' + old.hid);
    if (el) el.remove();
  }
  qhistAdd(h);
}
const qhistOf = hid => history.find(h => h.hid === hid);
// "Igor Stravinsky" from "Igor <b><u>Stravinsky</u></b> [accept ...]"
const answerMain = a => String(a || '').replace(/\s*[\[(][\s\S]*$/, '').trim() || String(a || '');
// Header verdict: your result solo; who got it in a room.
function qhistResult(h) {
  const c = h.snap, f = c ? c.roomFinal : h.lazy.final;
  if (f) {
    const who = b => b.name === f.me ? 'You' : b.name;
    const win = f.buzzes.find(b => b.res === 'C');
    const mine = f.buzzes.find(b => b.name === f.me && b.res === 'W');
    let text = f.voided ? 'Skipped' : win ? who(win) + ' ' + fmtPts(win.pts) : 'Dead';
    if (mine) text += ' · You ' + fmtPts(mine.pts);
    return { cls: win && win.name === f.me ? 'ok' : mine ? 'neg' : '', text };
  }
  const pi = c.units.findIndex(u => u.t === '(*)');
  const at = c.firstBuzzAt != null ? c.firstBuzzAt : h.buzzAt;
  if (h.res === 'C') return { cls: 'ok', text: pi >= 0 && at != null && at <= pi ? 'Power' : 'Correct' };
  if (h.res === 'W') return { cls: 'neg', text: 'Neg' };
  if (h.res === 'D') return { cls: '', text: 'Dead' };
  return { cls: '', text: 'Skipped' };
}
function qhistAdd(h) {
  // A room's cards sit in the room feed instead (roomFeed places them).
  if (room) return;
  const box = $('qhist'); if (!box) return;
  box.prepend(qhistEl(h));
}
function qhistEl(h) {
  const el = document.createElement('div');
  el.className = 'qh';
  el.id = 'qh-' + h.hid;
  el.dataset.hid = h.hid;
  el.innerHTML = qhistHeadHtml(h) + '<div class="qh-body"></div>';
  return el;
}
function qhistHeadHtml(h) {
  const r = qhistResult(h);
  // A room question from before you joined: only its answer until opened.
  const a = h.snap ? h.snap.q.a : h.lazy.ans, q = h.snap ? h.snap.q : null;
  return '<button class="qh-head" aria-expanded="false">'
    + '<span class="qh-ans">' + answerHTML(answerMain(a)) + '</span>'
    + '<span class="qh-meta">' + (q ? esc(q.cat + (q.sub && q.sub !== q.cat ? ' · ' + q.sub : '')) : '') + '</span>'
    + '<span class="qh-res' + (r.cls ? ' ' + r.cls : '') + '">' + esc(r.text) + '</span></button>';
}
function qhistBodyHtml(h) {
  const c = h.snap, q = c.q;
  let t = q.slug && TOPICS ? TOPICS[q.slug] : null;
  if (t && q.cat && t.category && t.category !== q.cat) t = null;   // same trust rule as showWiki
  return '<div class="qtext" id="qh-t-' + h.hid + '">' + doneTextHtml(c, h.buzzAt) + '</div>'
    + '<div class="ansline"><span class="anslbl">ANSWER:</span> <span class="answerline">' + answerHTML(q.a) + '</span></div>'
    + '<div class="verdict">' + (c.roomFinal ? roomVerdictHtml(c.roomFinal) : soloVerdictHtml(c, h.res, h.buzzAt)) + '</div>'
    + '<div class="qh-foot"><span>' + esc((q.setName || '') + srcLine(q)) + ' · ' + esc(q.cat + (q.sub && q.sub !== q.cat ? ' / ' + q.sub : '')) + '</span>'
    + (t ? '<a href="output/' + esc(q.slug) + '/stock.html">' + esc(t.name) + ' study guide</a>' : '') + '</div>';
}
function qhistToggle(h, open, scroll) {
  const el = $('qh-' + h.hid); if (!el) return;
  if (!h.snap) { roomCardLoad(h).then(() => { if (h.snap) qhistToggle(h, open, scroll); }); return; }
  if (open === undefined) open = !el.classList.contains('open');
  if (open) el.querySelector('.qh-body').innerHTML = qhistBodyHtml(h);
  else if ($('cluepanel').classList.contains('show') && clueRoot === 'qh-t-' + h.hid) closeCluePanel();
  el.classList.toggle('open', open);
  el.querySelector('.qh-head').setAttribute('aria-expanded', open ? 'true' : 'false');
  if (open && scroll) el.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
}
// K / Previous / swipe right: show or hide the last question.
function toggleLastQuestion() {
  const h = history[history.length - 1];
  if (h) qhistToggle(h, undefined, true);
}
// Session column: pull up the question behind a row.
function sessionRowReachable(rec) {
  return (cur && cur.rec === rec) || history.some(h => h.snap.rec === rec);
}
function openSessionRow(rec) {
  if (cur && cur.rec === rec) { $('qcard').scrollIntoView({ block: 'nearest', behavior: 'smooth' }); return; }
  const h = history.find(x => x.snap.rec === rec);
  if (h) qhistToggle(h, true, true);
}
/* ---------- clue lookup (semantic search over the whole corpus) ----------
   Tap a sentence on a finished or reviewed question -> losClueSearch
   (cloud: the sign-in-gated Worker /search; in-browser: local embedding
   + client-side index scan, no sign-in) -> resolve the returned (id,
   kind, sentence/part, set) rows to text via the published
   sets/{slug}.json shards. Sentence indices line up because
   splitSentences here and split_sentences in the pipeline are ports of
   each other. */
const CLUE_TOPN = 8;
function clueSetFor(slug) { return setShard(slug); }   // {tossups, bonuses}, the shared cache

const CLUE_SIGNIN = 'Sign in (top right), or switch clue search to In browser under More.';
// Which text the clue panel is searching from: the live card (#qtext) or
// the previous-question panel (#pv-text), and that question's id.
let clueRoot = 'qtext', clueQid = null;
function markClueSentence(si) {
  for (const el of document.querySelectorAll('.clue-s.on')) el.classList.remove('on');
  if (si == null) return;
  const el = document.querySelector('#' + clueRoot + ' .clue-s[data-si="' + si + '"]');
  if (el) el.classList.add('on');
}
function closeCluePanel() {
  $('cluepanel').classList.remove('show');
  markClueSentence(null);
  if (typeof syncSession === 'function') syncSession();
}

function openCluePanel(si, c, root) {
  c = c || cur;
  if (!c || !c.sents[si]) return;
  clueRoot = root || 'qtext';
  clueQid = c.q.id;
  const sent = c.sents[si];
  $('cluepanel').classList.add('show');
  markClueSentence(si);
  if (typeof syncSession === 'function') syncSession();
  $('cluequery').textContent = sent;
  $('cluefoot').textContent = losClueSearch.mode() === 'local'
    ? 'Searched in your browser. Switch to cloud search under More.'
    : 'Searched in the cloud. Switch to in-browser search under More.';
  $('cluebody').innerHTML = '<div class="cluenote">Searching the corpus&hellip;</div>';
  losClueSearch.search(sent, {})
    .then(res => renderClueResults(res.results || []))
    .catch(e => {
      $('cluebody').innerHTML = '<div class="cluenote">' + (e && e.signin
        ? CLUE_SIGNIN
        : 'Lookup failed (' + esc(String(e.message || e)) + ').') + '</div>';
    });
}

// Resolve /search result rows to display rows ({r, text, ans, pos}) via
// the set shards, dropping the excluded question and cross-set recycles.
// Shared by the clue panel and the missed-clues report.
function resolveClueRows(results, excludeId, topn) {
  const picks = results.filter(r => r.id !== excludeId && r.set).slice(0, topn);
  return Promise.all(picks.map(r => clueSetFor(r.set).then(shard => {
    if (r.kind === 0) {
      const doc = shard.tossups.get(r.id);
      if (!doc) return null;
      const sents = splitSentences(doc.question_sanitized || doc.question || '');
      return { r, text: sents[r.s] || '', ans: doc.answer_sanitized || doc.answer || '',
               pos: 'clue ' + (r.s + 1) + '/' + sents.length };
    }
    const doc = shard.bonuses.get(r.id);
    if (!doc) return null;
    const leadin = r.s === 255;
    const answers = doc.answers_sanitized || doc.answers || [];
    return {
      r,
      text: leadin ? (doc.leadin_sanitized || doc.leadin || '')
                   : ((doc.parts_sanitized || doc.parts || [])[r.s] || ''),
      // a leadin has no answer of its own — show its first part's answer
      ans: (leadin ? answers[0] : answers[r.s]) || '',
      pos: leadin ? 'bonus leadin' : 'bonus part',
    };
  }).catch(() => null))).then(rows => {
    const seen = new Set(), out = [];
    for (const row of rows) {
      if (!row || !row.text) continue;
      const key = row.text.slice(0, 80);
      if (seen.has(key)) continue; // same question recycled across sets
      seen.add(key);
      out.push(row);
    }
    return out;
  });
}

function clueItemHtml(row) {
  const slug = ID2SLUG ? ID2SLUG.get(row.r.id) : null;
  const ansHead = (row.ans || '').split('[')[0].split('(')[0].trim();
  const pos = row.pos + (row.r.set ? ' · ' + row.r.set.replace(/_/g, ' ') : '');
  return '<div class="clueitem">'
    + '<div class="clueans">' + esc(ansHead || '—')
    + (slug ? ' <a href="output/' + slug + '/stock.html" target="_blank" rel="noopener">study guide</a>' : '')
    + '<span class="cluepos">' + esc(pos) + '</span></div>'
    + '<div class="cluetext">' + esc(row.text) + '</div>'
    + '</div>';
}

function renderClueResults(results) {
  resolveClueRows(results, clueQid, CLUE_TOPN).then(rows => {
    $('cluebody').innerHTML = rows.map(clueItemHtml).join('')
      || '<div class="cluenote">No similar clues found.</div>';
  });
}

/* ---------- missed clues report (view-missed) ----------
   Session scope: every attempt recorded since this page load, worst buzz
   first (dead, then by buzz depth, deepest first). Each row queries the
   up-to-3 sentences BEFORE the last-heard one — the clues that should
   have converted — re-derived from the LOG row alone: rec.sent reconstructs
   the trim, bf*total recovers the buzz unit (bf is rounded to 3 decimals,
   exact for any question under ~500 units), and the unit's char offset
   lands in a sentence. Nothing extra is stored in LOG. Searches run
   through losClueSearch (cloud or in-browser) and cache per attempt. */
const MISSED_TOPN = 5;
const missedCache = new Map();   // id/ts -> {query, rows?}
let missedSeq = 0;

function missedQueryFor(rec, doc) {
  const text = doc.question_sanitized || doc.question || '';
  const plan = readingPlan(text, rec.sent || 0, rec.sent === 'score' ? !!rec.sg : true);
  const sents = plan.sents;
  if (!sents.length) return null;
  let lastHeard = sents.length - 1;          // no buzz: heard the giveaway
  if (rec.bf != null) {
    // Invert record()'s measure: bf * total is the position under the
    // hidden-words + read-units walk; the buzz unit is the count of read
    // units strictly before it, and that unit's sentence is the last one
    // heard (buzzing before the first read word: the first read sentence).
    const P = Math.round(rec.bf * plan.total);
    let fb = 0;
    while (fb < plan.units.length && plan.pos[fb] < P) fb++;
    lastHeard = fb > 0 ? plan.unitSent[fb - 1] : plan.startSent;
  }
  // Query the up-to-3 sentences before the last-heard one — a late buzz
  // means the clues that should have converted sit a couple back, not
  // just one. Buzzing inside sentence 0 falls back to sentence 0 itself.
  const queries = [];
  for (let k = 1; k <= 3; k++) {
    const qi = lastHeard - k;
    if (qi < 0) break;
    queries.push({ qi, text: sents[qi] });
  }
  if (!queries.length) queries.push({ qi: lastHeard, text: sents[lastHeard] });
  return { queries, lastHeard, n: sents.length };
}

function missedOrder() {
  return sessionRows.slice().sort((a, b) =>
    (b.bf == null ? 1.5 : b.bf) - (a.bf == null ? 1.5 : a.bf));
}

function missedCardHtml(rec, i) {
  const res = rec.res === 'C' ? ['ok', rec.pow ? 'power' : 'correct']
    : rec.res === 'W' ? ['neg', 'neg'] : ['dead', 'dead'];
  const pct = rec.bf != null ? Math.round(rec.bf * 100) : null;
  const meta = [rec.cat, rec.diff != null ? 'diff ' + rec.diff : null].filter(Boolean).join(' · ');
  return '<div class="mc" id="mc' + i + '">'
    + '<div class="mc-head">'
    + '<span class="mc-depth">' + (pct != null ? pct + '<small>%</small>' : '—') + '</span>'
    + '<span class="mc-res ' + res[0] + '">' + res[1] + '</span>'
    + '<span class="mc-ans">' + esc(rec.aDisp || rec.ans || '—')
    + (rec.t ? ' <a href="output/' + esc(rec.t) + '/stock.html" target="_blank" rel="noopener">wiki ↗</a>' : '')
    + '</span>'
    + '<span class="mc-meta">' + esc(meta) + '</span></div>'
    + '<div class="mc-bar"><i class="' + res[0] + '" style="width:' + (pct != null ? pct : 100) + '%"></i></div>'
    + '<div class="mc-queries"><div class="cluenote">loading&hellip;</div></div>'
    + '</div>';
}

function missedNote(rows, searching) {
  const n = k => rows.filter(r => r.res === k).length;
  $('missednote').textContent = 'This session · ' + rows.length + ' played · '
    + n('D') + ' dead · ' + n('W') + ' negs · ' + n('C') + ' correct · worst buzz first'
    + (searching ? ' · searching ' + searching : '');
}

function renderMissed() {
  const rows = missedOrder();
  if (!rows.length) {
    $('missednote').textContent = '';
    $('missedlist').innerHTML = '<div class="empty">Nothing this session yet. Play some questions first.</div>';
    return;
  }
  missedNote(rows, '');
  $('missedlist').innerHTML = rows.map((rec, i) => missedCardHtml(rec, i)).join('');
  const seq = ++missedSeq;
  const canSearch = losClueSearch.mode() === 'local'
    || !!(window.losReaderHook.searchAuth && window.losReaderHook.searchAuth());
  let done = 0;
  const items = rows.map((rec, i) => ({ rec, i }));
  const lane = async slice => {
    for (const it of slice) {
      if (seq !== missedSeq) return;
      await missedOne(it.rec, it.i, canSearch);
      done++;
      if (seq === missedSeq && canSearch && done < rows.length)
        missedNote(rows, done + ' of ' + rows.length);
    }
  };
  const lanes = [[], []];
  items.forEach((it, ix) => lanes[ix % 2].push(it));
  Promise.all(lanes.map(lane)).then(() => { if (seq === missedSeq) missedNote(rows, ''); });
}

async function missedOne(rec, i, canSearch) {
  const card = document.getElementById('mc' + i);
  if (!card) return;
  const wrap = card.querySelector('.mc-queries');
  const key = rec.id + '/' + rec.ts;
  const SIGNIN = CLUE_SIGNIN;
  try {
    let entry = missedCache.get(key);
    if (!entry) {
      const r = ID2ROW.get(rec.id);
      if (r == null) throw new Error('not in the published catalog');
      const docs = await shardFor(CAT.tossups.set[r]);
      const doc = docs.get(rec.id);
      if (!doc) throw new Error('question text unavailable');
      const mq = missedQueryFor(rec, doc);
      if (!mq) throw new Error('no sentences');
      entry = { n: mq.n, queries: mq.queries };   // q.rows cache per sentence
      missedCache.set(key, entry);
    }
    wrap.innerHTML = entry.queries.map(q =>
      '<div class="mc-q">'
      + '<div class="mc-query"><span class="lbl">clue ' + (q.qi + 1) + '/' + entry.n + '</span>'
      + esc(q.text) + '</div>'
      + '<div class="mc-sim"><div class="cluenote">'
      + (canSearch ? 'queued' : SIGNIN) + '</div></div>'
      + '</div>').join('');
    if (!canSearch) return;
    for (let k = 0; k < entry.queries.length; k++) {
      const q = entry.queries[k];
      const simEl = wrap.children[k].querySelector('.mc-sim');
      if (!q.rows) {
        simEl.innerHTML = '<div class="cluenote">searching&hellip;</div>';
        const res = await losClueSearch.search(q.text, {});
        q.rows = await resolveClueRows(res.results || [], rec.id, MISSED_TOPN);
      }
      if (!q.rows.length) {
        simEl.innerHTML = '<div class="cluenote">No similar clues found.</div>';
        continue;
      }
      const open = i === 0 && k === 0;
      simEl.innerHTML = '<button class="simtoggle">' + (open ? '▾' : '▸') + ' '
        + q.rows.length + ' similar clue' + (q.rows.length > 1 ? 's' : '') + '</button>'
        + '<div class="simlist' + (open ? ' open' : '') + '">'
        + q.rows.map(clueItemHtml).join('') + '</div>';
    }
  } catch (e) {
    wrap.innerHTML = '<div class="cluenote">'
      + (e && e.signin ? SIGNIN
                       : 'Lookup failed (' + esc(String(e.message || e)) + ').')
      + '</div>';
  }
}

function renderVerdict(res) {
  const pct = buzzPct();   // last buzz — what the player just did
  const word = res === 'C' ? (poweredBuzz() ? 'Power!' : 'Correct')
    : (res === 'W' && cur.lateCorrect) ? 'Correct, but negged' : 'Wrong';
  setStatus(res === 'C' ? 'done-c' : 'done-w', word + (pct != null ? ' · ' + pct + '%' : ''));
}
function buzzPct() {
  if (buzzAt == null) return null;
  const plan = cur.plan;
  return Math.round(plan.pos[Math.min(buzzAt, plan.units.length)] / plan.total * 100);
}
function poweredBuzz() {
  const pi = cur.units.findIndex(u => u.t === '(*)');
  const at = cur.firstBuzzAt != null ? cur.firstBuzzAt : buzzAt;   // power = first buzz
  return pi >= 0 && at != null && at <= pi;
}
// Your result on a finished solo question, as buzz lines.
function soloVerdictHtml(c, res, bAt) {
  if (!res) return buzzLineHtml({ badge: 'Skipped', cls: 'none' });
  if (res === 'D') return buzzLineHtml({ badge: 'No buzz', cls: 'none' });
  const pi = c.units.findIndex(u => u.t === '(*)');
  const at = c.firstBuzzAt != null ? c.firstBuzzAt : bAt;
  if (res === 'C') return buzzLineHtml({ cls: 'ok', name: 'You', said: c.userRaw,
    note: pi >= 0 && at != null && at <= pi ? '+15, power' : '+10' });
  if (c.lateCorrect) return buzzLineHtml({ cls: 'neg', name: 'You', said: c.userRaw,
    note: '−5: right on a later buzz, but the first one was a neg' });
  return buzzLineHtml({ cls: 'neg', name: 'You', said: c.userRaw, note: at != null && at < c.units.length ? '−5' : '0' });
}
// One qbreader-style buzz line: a coloured badge (green accepted, red
// rejected, yellow prompt, blue while answering), who, what they said.
function buzzLineHtml(b) {
  return '<div class="bline"><span class="bbadge' + (b.cls ? ' ' + b.cls : '') + '">' + esc(b.badge || 'Buzz') + '</span>'
    + (b.name ? ' <b>' + esc(b.name) + '</b>' : '')
    + (b.said != null && b.said !== '' ? ' <span class="bsaid">' + esc(b.said) + '</span>' : '')
    + (b.tag ? ' <span class="bbadge ' + (b.tagCls || '') + '">' + esc(b.tag) + '</span>' : '')
    + (b.note ? ' <span class="bnote">' + esc(b.note) + '</span>' : '') + '</div>';
}
function showJudge(res) {
  renderQText();
  $('judge').classList.add('show');
  const overridable = res === 'C' || res === 'W';   // you actually answered
  $('verdict').className = 'verdict';
  $('verdict').innerHTML = soloVerdictHtml(cur, res, buzzAt);
  $('answerline').innerHTML = answerHTML(cur.q.a);
  // override row — the auto-check is a suggestion; let the reader correct it
  const sg = $('selfgrade');
  sg.style.display = overridable ? 'flex' : 'none';
  $('sg-right').classList.toggle('on', res === 'C');
  $('sg-wrong').classList.toggle('on', res === 'W');
  $('m-set').textContent = cur.q.setName || '';
  $('m-src').textContent = srcLine(cur.q);
  $('taplookup').style.display = '';
  showWiki();
  if (typeof syncSession === 'function') syncSession();   // a regrade moves the tally
}

function showWiki() {
  const q = cur.q;
  const slug = q.slug;
  let t = slug ? TOPICS[slug] : null;
  // Trust the wiki topic only when its category matches the question's — a
  // "Mendelssohn" music tossup must not resolve to a philosophy page.
  if (t && q.cat && t.category && t.category !== q.cat) t = null;

  const topicBlock = $('w-topicblock');
  if (t) {
    topicBlock.style.display = '';
    $('w-topic').textContent = t.name;
    $('w-topic').href = 'output/' + slug + '/stock.html';
    $('j-guide').textContent = t.name + ' study guide';
    $('j-guide').href = 'output/' + slug + '/stock.html';
    const bits = [];
    if (t.year != null) bits.push(t.year < 0 ? Math.abs(t.year) + ' BCE' : String(t.year));
    if (t.country) bits.push(t.country);
    bits.push(t.category + (t.subcategory && t.subcategory !== t.category ? ' · ' + t.subcategory : ''));
    $('w-meta').textContent = bits.join(' · ');
    const tagEl = $('w-tags'); tagEl.innerHTML = '';
    for (const tag of (t.tags || [])) {
      const c = chip(tag, null, false);
      if (FACETS_ON) { c.title = 'Practice this: add to scope'; c.onclick = () => { filters.tags.add(tag); onFilter(); window.scrollTo({ top: 0 }); }; }
      tagEl.appendChild(c);
    }
    // Related — restricted to the SAME category, so a composer suggests other
    // composers (Schumann), not cross-domain co-mentions (Spinoza/Lessing).
    const relEl = $('w-rel'); relEl.innerHTML = '';
    const rel = (t.related || [])
      .filter(x => { const rt = TOPICS[x.slug]; return rt && (!q.cat || rt.category === q.cat); })
      .slice(0, 5);
    if (rel.length) {
      const lbl = document.createElement('span');
      lbl.className = 'subhead'; lbl.style.margin = '0.1rem 0.4rem 0 0'; lbl.textContent = 'Related:';
      relEl.appendChild(lbl);
      for (const x of rel) {
        const a = document.createElement('a');
        a.className = 'chip'; a.style.color = 'var(--wiki)';
        a.textContent = x.topic; a.href = 'output/' + x.slug + '/stock.html';
        relEl.appendChild(a);
      }
    }
  } else {
    topicBlock.style.display = 'none';
    $('j-guide').textContent = '';
  }

  if (t) $('wikibox').classList.add('show');
  else $('wikibox').classList.remove('show');
}

/* ---------- stats ----------
   Each attempt: res C(correct)/W(neg — buzzed wrong)/D(dead — no buzz);
   bf = buzz fraction into the FULL question (0=start, 1=end), null if no
   buzz; celerity = mean(1-bf) over correct buzzes. Exactly one row per
   question even in multibuzz mode: res is 'W' if ANY buzz was wrong, and
   bf/pow are taken from the FIRST buzz. */
function record(res) {
  const plan = cur.plan;
  const fb = cur.firstBuzzAt != null ? cur.firstBuzzAt : buzzAt;
  // The plan's measure (hidden words + read units, original order): equals
  // the old (skipWords + fb) / total for full and last-n reads, and stays a
  // monotone full-question fraction in score mode's interleaved reads.
  const bf = fb == null ? null : plan.pos[Math.min(fb, plan.units.length)] / plan.total;
  const q = cur.q;
  const row = {
    id: q.id, t: q.slug || null, ans: answerKey(q.a, q.as) || null,
    aDisp: (q.as || '').split('[')[0].split('(')[0].trim() || q.as || '',
    cat: q.cat, sub: q.sub, section: q.section || null, diff: q.d,
    res, bf: bf == null ? null : Math.round(bf * 1000) / 1000,
    pow: res === 'C' && poweredBuzz(), sent: plan.sentSetting, ts: Date.now(),
  };
  // Score mode needs the giveaway flag too, so missedQueryFor can re-derive
  // the exact read mask from the row alone.
  if (plan.sentSetting === 'score') row.sg = plan.giveaway;
  if (cur.room) row.room = true;   // played in a multiplayer room
  LOG.push(row);
  sessionRows.push(LOG[LOG.length - 1]);
  cur.rec = LOG[LOG.length - 1];   // lets the session column find this question again
  saveLog();
  if (window.losReaderHook.onRecord) try { window.losReaderHook.onRecord(); } catch (e) {}
}

// --- stats state ---
let statsDims = new Set(['cat']);         // breakdown dimensions (composite pivot)
let statsSort = { col: 'acc', dir: 1 };   // 1 asc (weakest first), -1 desc
let statsSetsAll = false;                 // the Set facet row shows every played set
// Scope filters the WHOLE stats view; each facet is a multi-select set,
// empty = all. The breakdown then groups rows by every active dimension —
// scope Literature+History at diff 2-3, pivot Subcategory×Difficulty to
// compare, e.g., celerity per subcategory per level.
const statsScope = { set: new Set(), packet: new Set(), cat: new Set(), sub: new Set(), section: new Set(), diff: new Set() };
const DIM_ORDER = ['set', 'packet', 'cat', 'sub', 'section', 'diff'];
const DIM_LABEL = { set: 'Set', packet: 'Packet', cat: 'Category', sub: 'Subcategory', section: 'Group', diff: 'Difficulty' };
// A LOG row's set and packet come from its question id (rows don't store
// them), so every attempt counts, whichever mode it was played in.
const SETINFO = new Map();
function setInfo(id) {
  if (typeof CAT === 'undefined' || !CAT || typeof ID2ROW === 'undefined' || !ID2ROW) return null;
  if (SETINFO.has(id)) return SETINFO.get(id);
  const r = ID2ROW.get(id), T = CAT.tossups;
  const v = r == null ? null : { set: CAT.sets[T.set[r]].name, si: T.set[r], packet: T.packet ? T.packet[r] : null };
  SETINFO.set(id, v);
  return v;
}
// Facet value of a LOG row, as the string the scope sets hold.
function fieldOf(r, f) {
  if (f === 'set') { const i = setInfo(r.id); return i ? i.set : null; }
  if (f === 'packet') { const i = setInfo(r.id); return i && i.packet != null ? String(i.packet) : null; }
  const v = r[f];
  return v == null || v === '' ? null : String(v);
}
const DIMS = {
  set: r => fieldOf(r, 'set'),
  packet: r => { const p = fieldOf(r, 'packet'); return p == null ? null : 'Packet ' + p; },
  cat: r => r.cat, sub: r => r.sub, section: r => r.section, diff: r => r.diff != null ? 'Diff ' + r.diff : null,
};
// The packet facet and dimension only mean something inside one set.
const oneSet = () => statsScope.set.size === 1;

function scopedLog() {
  return LOG.filter(r => DIM_ORDER.every(f => !statsScope[f].size || statsScope[f].has(fieldOf(r, f))));
}
// values offered for one facet: distinct log values under the OTHER facets,
// so each chip row only lists options compatible with the rest of the scope.
// Sets come newest first (by first attempt's recency), numbers numerically.
function facetVals(facet) {
  const s = new Map();
  for (const r of LOG) {
    let ok = true;
    for (const f of DIM_ORDER) {
      if (f === facet) continue;
      if (statsScope[f].size && !statsScope[f].has(fieldOf(r, f))) { ok = false; break; }
    }
    if (!ok) continue;
    const v = fieldOf(r, facet);
    if (v != null) s.set(v, Math.max(s.get(v) || 0, r.ts || 0));
  }
  if (facet === 'set') return [...s.keys()].sort((a, b) => s.get(b) - s.get(a));
  return [...s.keys()].sort(facet === 'diff' || facet === 'packet' ? (a, b) => a - b : undefined);
}
// a dropped category/subcategory takes its orphaned finer picks along;
// packets only survive while exactly one set is picked
function pruneScope() {
  const keep = (field, pred) => {
    const ok = new Set();
    for (const r of LOG) if (pred(r)) ok.add(fieldOf(r, field));
    for (const x of [...statsScope[field]]) if (!ok.has(x)) statsScope[field].delete(x);
  };
  keep('sub', r => !statsScope.cat.size || statsScope.cat.has(r.cat));
  keep('section', r => (!statsScope.cat.size || statsScope.cat.has(r.cat))
    && (!statsScope.sub.size || statsScope.sub.has(r.sub)));
  if (!oneSet()) { statsScope.packet.clear(); statsDims.delete('packet'); if (!statsDims.size) statsDims.add('cat'); }
}
// composite breakdown key: active dimension values joined on NUL (a char
// no taxonomy value contains; statTable name() splits it back apart);
// a null dimension value drops the row
const KEY_SEP = '\u0000';
function compositeKey(r) {
  const parts = [];
  for (const d of DIM_ORDER) {
    if (!statsDims.has(d)) continue;
    const v = DIMS[d](r);
    if (v == null || v === '') return null;
    parts.push(v);
  }
  return parts.join(KEY_SEP);
}

function aggBy(keyFn, data) {
  const m = new Map();
  for (const r of (data || LOG)) {
    const keys = keyFn(r); if (keys == null) continue;
    for (const k of (Array.isArray(keys) ? keys : [keys])) {
      if (k == null || k === '') continue;
      let a = m.get(k);
      if (!a) { a = { n: 0, c: 0, neg: 0, dead: 0, celSum: 0, celN: 0, pow: 0 }; m.set(k, a); }
      a.n++;
      if (r.res === 'C') { a.c++; if (r.pow) a.pow++; if (r.bf != null) { a.celSum += 1 - r.bf; a.celN++; } }
      else if (r.res === 'W') a.neg++;
      else if (r.res === 'D') a.dead++;
    }
  }
  return [...m.entries()].map(([k, a]) => ({
    k, n: a.n, acc: a.c / a.n, neg: a.neg / a.n, dead: a.dead / a.n,
    cel: a.celN ? a.celSum / a.celN : null,
  }));
}

const pctCol = v => v < 0.5 ? 'var(--bad)' : v < 0.75 ? 'var(--accent)' : 'var(--good)';
const fmtPct = v => v == null ? '—' : Math.round(v * 100) + '%';

/* ---------- progress over time ----------
   A rolling average of the scoped log in play order. Each point is the
   trailing window ENDING at that attempt, so the line reads "where I was
   by then" at every x. The window is user-set (10 .. everything in scope);
   at its maximum every window starts at attempt 0, which makes the line a
   running career average converging on the headline tile.

   Accuracy/neg get a Wilson interval, celerity a normal SE on the mean of
   (1-bf) over correct buzzes only — so its point count differs from the
   window size. The band is the honest part: on a thin window it is wide,
   and the eye correctly refuses to read a trend into it.

   Prefix sums make this O(n) at any window size, so dragging the window
   control repaints without lag even when the window is the whole history. */
const WIN_MIN = 10;      // below this a rolling rate is noise, not signal
const MIN_WIN_PTS = 12;  // don't emit points before a window can mean anything

// Wilson score interval — the honest band for a rate out of n trials.
function wilson(k, n) {
  if (!n) return [0, 1];
  const z = 1.96, p = k / n, den = 1 + z * z / n;
  const c = p + z * z / (2 * n);
  const w = z * Math.sqrt(p * (1 - p) / n + z * z / (4 * n * n));
  return [Math.max(0, (c - w) / den), Math.min(1, (c + w) / den)];
}

// rows must be in play order. metric: 'acc' | 'neg' | 'cel'.
function rollup(rows, W, metric) {
  const n = rows.length;
  W = Math.max(2, Math.min(W, n));
  // prefix[i] = total over rows[0..i-1]
  const cC = new Float64Array(n + 1), cW = new Float64Array(n + 1);
  const cN = new Float64Array(n + 1), cS = new Float64Array(n + 1), cQ = new Float64Array(n + 1);
  const cP = new Float64Array(n + 1), cPQ = new Float64Array(n + 1);
  for (let i = 0; i < n; i++) {
    const r = rows[i];
    const hasCel = r.res === 'C' && r.bf != null;
    const cel = hasCel ? 1 - r.bf : 0;
    const pt = r.res === 'C' ? (r.pow ? 15 : 10) : r.res === 'W' ? -5 : 0;
    cP[i + 1] = cP[i] + pt;
    cPQ[i + 1] = cPQ[i] + pt * pt;
    cC[i + 1] = cC[i] + (r.res === 'C' ? 1 : 0);
    cW[i + 1] = cW[i] + (r.res === 'W' ? 1 : 0);
    cN[i + 1] = cN[i] + (hasCel ? 1 : 0);
    cS[i + 1] = cS[i] + cel;
    cQ[i + 1] = cQ[i] + cel * cel;
  }
  const out = [];
  for (let i = 0; i < n; i++) {
    if (i + 1 < Math.min(W, MIN_WIN_PTS)) continue;
    const a = Math.max(0, i - W + 1), b = i + 1;   // half-open [a, b)
    let v, lo, hi, cnt;
    if (metric === 'acc' || metric === 'neg') {
      cnt = b - a;
      const k = metric === 'acc' ? cC[b] - cC[a] : cW[b] - cW[a];
      v = k / cnt;
      [lo, hi] = wilson(k, cnt);
    } else if (metric === 'ppq') {
      cnt = b - a;
      const S = cP[b] - cP[a], Q = cPQ[b] - cPQ[a];
      v = S / cnt;
      const varr = cnt > 1 ? Math.max(0, (Q - S * S / cnt) / (cnt - 1)) : 0;
      const se = Math.sqrt(varr / cnt);
      lo = v - 1.96 * se; hi = v + 1.96 * se;
    } else {
      cnt = cN[b] - cN[a];
      if (cnt < 5) continue;                        // a mean of <5 buzzes is noise
      const S = cS[b] - cS[a], Q = cQ[b] - cQ[a];
      v = S / cnt;
      const varr = cnt > 1 ? Math.max(0, (Q - S * S / cnt) / (cnt - 1)) : 0;
      const se = Math.sqrt(varr / cnt);
      lo = Math.max(0, v - 1.96 * se); hi = Math.min(1, v + 1.96 * se);
    }
    out.push({ i, ts: rows[i].ts, v, lo, hi, n: cnt });
  }
  return out;
}

// Pinned breakdown rows are drawn as extra series. Colors are assigned by
// slot, never by rank, so a re-sort never repaints a series.
const SERIES_COLS = ['#6b9eff', '#e0655f', '#b98adf', '#5dbb7a'];
// Split lines get their own six, ordered so no adjacent pair collapses under
// red-green or blue-yellow color blindness (checked, not eyeballed).
const SPLIT_COLS = ['#e8b04a', '#6b9eff', '#e0655f', '#5ec8b8', '#b98adf', '#5dbb7a'];
const SPLIT_LABEL = { none: 'None', cat: 'Category', sub: 'Subcategory',
                      section: 'Group', diff: 'Difficulty' };
const SPLIT_ORDER = ['none', 'cat', 'sub', 'section', 'diff'];
const SPLIT_MAX = 6;      // more lines than this is unreadable, whatever the palette
const SPLIT_MIN_N = 30;   // a line under this is noise pretending to be a trend
const METRIC_COL = { acc: '#e8b04a', cel: '#6b9eff', neg: '#e0655f', ppq: '#5ec8b8' };
const METRIC_LBL = { acc: 'Accuracy', cel: 'Celerity', neg: 'Neg rate', ppq: 'Points' };
const PROG_MAX_PINS = 4;
const progState = { x: 'idx', metrics: new Set(['acc', 'cel']), W: 50, wmax: false,
                     base: 'raw', split: 'none', hidden: new Set(), pins: [] };

/* Which single metric a split chart draws. Several lines times several
   metrics is unreadable, so splitting collapses to one: the first enabled
   metric the mode supports. */
function splitMetric() {
  const order = progState.base === 'adj' ? ['acc', 'ppq', 'neg'] : ['acc', 'cel', 'neg', 'ppq'];
  for (const m of order) if (progState.metrics.has(m)) return m;
  return 'acc';
}

/* The groups a split draws, largest first, capped. Color is assigned from a
   stable alphabetical order over the WHOLE log rather than by rank, so
   narrowing the scope or reordering never repaints a surviving line. */
function splitGroups(data) {
  const dim = progState.split;
  if (dim === 'none') return null;
  const keyOf = DIMS[dim];
  const groups = new Map();
  data.forEach((r, i) => {
    const k = keyOf(r);
    if (k == null || k === '') return;
    let a = groups.get(k);
    if (!a) { a = []; groups.set(k, a); }
    a.push(i);
  });
  const stable = [...new Set(LOG.map(keyOf).filter(k => k != null && k !== ''))]
    .sort(dim === 'diff' ? undefined : (a, b) => a.localeCompare(b));
  const eligible = [...groups.entries()].filter(([, v]) => v.length >= SPLIT_MIN_N);
  const shown = eligible.sort((a, b) => b[1].length - a[1].length).slice(0, SPLIT_MAX)
    .sort((a, b) => stable.indexOf(a[0]) - stable.indexOf(b[0]));
  return { shown, dropped: eligible.length - shown.length,
           thin: groups.size - eligible.length };
}

function progWindow(n) {
  return progState.wmax ? Math.max(WIN_MIN, n) : Math.min(progState.W, Math.max(WIN_MIN, n));
}
// Keep the window legal for the current scope; Max follows the scope down.
function clampWindow(n) {
  const hi = Math.max(WIN_MIN, n);
  if (progState.wmax) progState.W = hi;
  progState.W = Math.max(WIN_MIN, Math.min(progState.W, hi));
  return progState.W;
}

const PROG_MIN_ROWS = 25;
// an answerline needs a few sightings before a miss rate means anything
const ANS_MIN = 6;
function progressBlock(data) {
  let h = '<h2 class="sechead">Progress</h2>';
  if (data.length < PROG_MIN_ROWS)
    return h + '<div class="statnote">A trend needs about ' + PROG_MIN_ROWS
      + ' questions; this scope has ' + data.length + '.</div>';
  const n = clampWindow(data.length);
  const mbtn = m => '<button class="dimbtn' + (progState.metrics.has(m) ? ' on' : '')
    + '" data-pm="' + m + '">' + METRIC_LBL[m] + '</button>';
  h += '<div class="ctlrow" id="progctl">'
    + '<div class="ctlgrp"><span class="ctllbl">x</span>'
    + '<button class="dimbtn' + (progState.x === 'idx' ? ' on' : '') + '" data-px="idx">Attempts</button>'
    + '<button class="dimbtn' + (progState.x === 'date' ? ' on' : '') + '" data-px="date">Calendar</button></div>'
    + '<div class="ctlgrp"><span class="ctllbl">show</span>' + mbtn('acc') + mbtn('cel') + mbtn('neg') + mbtn('ppq') + '</div>'
    + '<div class="ctlgrp"><span class="ctllbl">split by</span>'
    + SPLIT_ORDER.map(s => '<button class="dimbtn' + (progState.split === s ? ' on' : '')
        + '" data-ps="' + s + '">' + SPLIT_LABEL[s] + '</button>').join('') + '</div>'
    + '<div class="ctlgrp"><span class="ctllbl">baseline</span>'
    + '<button class="dimbtn' + (progState.base === 'raw' ? ' on' : '') + '" data-pb="raw">Raw</button>'
    + '<button class="dimbtn' + (progState.base === 'adj' ? ' on' : '') + '" data-pb="adj">Vs my average</button></div>'
    + '<div class="ctlgrp"><span class="ctllbl">window</span>'
    + '<input type="range" id="progwin" class="wslider" min="' + WIN_MIN + '" max="' + Math.max(WIN_MIN, data.length)
    + '" step="1" value="' + n + '"' + (progState.wmax ? ' disabled' : '') + '>'
    + '<input type="number" id="progwinn" class="wnum" min="' + WIN_MIN + '" max="' + Math.max(WIN_MIN, data.length)
    + '" step="1" value="' + n + '">'
    + '<button class="dimbtn' + (progState.wmax ? ' on' : '') + '" id="progmax">Max</button></div>'
    + '</div>'
    + '<div class="progwrap"><canvas id="progcanvas" class="progcv"></canvas><div class="progtip" id="progtip"></div></div>'
    + '<div class="proglegend" id="proglegend"></div>'
    + '<div class="statnote" id="prognote"></div>';
  return h;
}

// hover x in canvas px, or null. Kept outside the redraw so a repaint
// during a drag doesn't drop the crosshair.
let progHover = null, progGeom = null;

/* Series for the chart. Three shapes:
   - split off, raw:  one line per enabled metric, plus any pinned rows
   - split on:        one line per group of the split dimension, one metric
   - baseline "vs my average": the line is the rolling gap between what a
     group returned and what the difficulty-and-date model expected of an
     average you. Overall metric lines are omitted there, because their
     residual is zero by construction and says nothing. */
function progSeries(data) {
  const win = progWindow(data.length);
  const adj = progState.base === 'adj';
  const out = [];

  const split = splitGroups(data);
  if (split) {
    const metric = splitMetric();
    const mdl = adj ? strengthModel(data, STRENGTH_METRIC[metric] ? metric : 'acc', progState.split) : null;
    if (adj && !mdl) return out;
    const M = adj ? STRENGTH_METRIC[metric] : null;
    split.shown.forEach(([name, idxs], i) => {
      const col = SPLIT_COLS[i % SPLIT_COLS.length];
      const label = progState.split === 'diff' ? String(name) : name;
      if (progState.hidden.has(label)) { out.push({ label, col, pts: [], off: true, metric }); return; }
      const subWin = Math.max(WIN_MIN, Math.round(win * idxs.length / data.length));
      let pts;
      if (adj) {
        pts = rollMean(idxs.map(i2 => ({ ts: data[i2].ts, i: i2, y: M.val(data[i2]) - mdl.expect[i2] })), subWin);
      } else {
        pts = rollup(idxs.map(i2 => data[i2]), subWin, metric);
        // rollup indexes within the subset; remap onto the full x axis
        pts = pts.map(p => ({ ...p, i: idxs[p.i] }));
      }
      out.push({ label, col, pts, band: false, adj, metric });
    });
    return out;
  }

  if (adj) {
    const metric = splitMetric();
    const mdl = strengthModel(data, metric);
    if (!mdl) return out;
    const M = STRENGTH_METRIC[metric];
    progState.pins.forEach((pin, i) => {
      const sub = [];
      data.forEach((r, idx) => {
        if (compositeKey(r) === pin) sub.push({ ts: r.ts, i: idx, y: M.val(r) - mdl.expect[idx] });
      });
      if (sub.length < 20) return;
      const subWin = Math.max(WIN_MIN, Math.round(win * sub.length / data.length));
      out.push({
        label: pin.split(KEY_SEP).join(' · '), col: SERIES_COLS[i % SERIES_COLS.length],
        pts: rollMean(sub, subWin), band: false, adj: true, metric,
      });
    });
    return out;
  }

  for (const m of ['acc', 'cel', 'neg', 'ppq']) {
    if (!progState.metrics.has(m)) continue;
    out.push({
      label: METRIC_LBL[m], col: METRIC_COL[m],
      pts: rollup(data, win, m), band: progState.pins.length === 0, metric: m,
    });
  }
  progState.pins.forEach((pin, i) => {
    const sub = data.filter(r => compositeKey(r) === pin);
    if (sub.length < 20) return;
    // Scale the window to the subset so a pinned row is smoothed over the
    // same stretch of TIME as the overall line, not the same question count.
    const subWin = Math.max(WIN_MIN, Math.round(win * sub.length / data.length));
    out.push({
      label: pin.split(KEY_SEP).join(' · '), col: SERIES_COLS[i % SERIES_COLS.length],
      pts: rollup(sub, subWin, 'acc'), band: false, dash: true, metric: 'acc',
    });
  });
  return out;
}

// trailing rolling mean of arbitrary values (the residual series), shaped
// like rollup's output so the drawing code does not care which it got
function rollMean(vals, W) {
  const n = vals.length;
  W = Math.max(2, Math.min(W, n));
  const c = new Float64Array(n + 1);
  for (let i = 0; i < n; i++) c[i + 1] = c[i] + vals[i].y;
  const out = [];
  for (let i = 0; i < n; i++) {
    if (i + 1 < Math.min(W, MIN_WIN_PTS)) continue;
    const a = Math.max(0, i - W + 1), b = i + 1, cnt = b - a;
    const v = (c[b] - c[a]) / cnt;
    out.push({ i: vals[i].i, ts: vals[i].ts, v, lo: v, hi: v, n: cnt });
  }
  return out;
}

function nearestPt(pts, xv, xof) {
  let best = null, bd = Infinity;
  for (const p of pts) { const d = Math.abs(xof(p) - xv); if (d < bd) { bd = d; best = p; } }
  return best;
}
const fmtDay = ts => new Date(ts).toLocaleDateString(undefined, { month: 'short', day: 'numeric' });

/* Canvas colours follow the page theme. Chart chrome reads the CSS colour
   variables at draw time; the series hues (stored as their dark-mode hex,
   so slot colours stay stable) swap to deeper variants on a light page. */
const LIGHT_HUE = { '#e8b04a': '#b7791f', '#6b9eff': '#2563eb', '#e0655f': '#dc2626',
  '#5ec8b8': '#0d9488', '#b98adf': '#7c3aed', '#5dbb7a': '#15803d', '#9aa0a7': '#71717a' };
function chartTheme() {
  const cs = getComputedStyle(document.documentElement);
  const v = (n, d) => cs.getPropertyValue(n).trim() || d;
  const dark = /dark/.test(cs.colorScheme || cs.getPropertyValue('color-scheme'));
  return {
    dark,
    grid: dark ? v('--c-border', '#3a3f47') : v('--c-faint2', '#a1a1aa'),
    faint: v('--c-faint', '#808790'),
    text: v('--c-text', '#c8ccd1'),
    ring: v('--c-raised', '#1a1f25'),
    bars: dark ? 'rgba(128,135,144,0.14)' : 'rgba(82,82,91,0.10)',
    hue: h => (dark ? h : (LIGHT_HUE[h] || h)),
  };
}
function drawProgress(data) {
  const cv = $('progcanvas'); if (!cv || !cv.getContext) return;
  if (data.length < PROG_MIN_ROWS) return;
  const ctx = cv.getContext('2d');
  const dpr = window.devicePixelRatio || 1;
  const W = cv.clientWidth, H = cv.clientHeight;
  if (!W || !H) return;
  cv.width = Math.round(W * dpr); cv.height = Math.round(H * dpr);
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  ctx.clearRect(0, 0, W, H);
  const L = 44, R = 16, T = 14, B = 40;
  const px0 = L, px1 = W - R, py0 = T, py1 = H - B;
  const th = chartTheme();
  const cBorder = th.grid, cFaint = th.faint;
  const byDate = progState.x === 'date';
  const xmin = byDate ? data[0].ts : 0;
  const xmax = byDate ? data[data.length - 1].ts : data.length - 1;
  const X = v => px0 + (xmax === xmin ? 0.5 : (v - xmin) / (xmax - xmin)) * (px1 - px0);
  const xof = p => byDate ? p.ts : p.i;
  // series first: in adjusted mode the y range comes from the residuals,
  // which are a delta around zero rather than a 0-1 rate
  const series = progSeries(data);
  const adj = progState.base === 'adj';
  const adjM = adj && series.length ? STRENGTH_METRIC[series[0].metric] : null;
  const vals = series.flatMap(s => s.pts.map(p => p.v));
  let ymin = 0, ymax = 1;
  if (adj) {
    const mx = Math.max(0.02 / (adjM ? adjM.scale / 100 : 1), ...vals.map(Math.abs)) * 1.3;
    ymin = -mx; ymax = mx;
  } else if (series.length && series.every(s => s.metric === 'ppq') && vals.length) {
    // points per question is not a 0-1 rate; give it its own room
    ymin = Math.min(0, ...vals) - 1; ymax = Math.max(...vals) + 1;
  }
  const Y = v => py1 - (v - ymin) / (ymax - ymin) * (py1 - py0);

  // how much you played, own scale, recessive
  const NB = Math.min(48, Math.max(12, Math.round((px1 - px0) / 22)));
  const bins = new Array(NB).fill(0);
  for (let i = 0; i < data.length; i++) {
    const f = byDate ? (xmax === xmin ? 0 : (data[i].ts - xmin) / (xmax - xmin)) : i / data.length;
    bins[Math.min(NB - 1, Math.floor(f * NB))]++;
  }
  const maxB = Math.max(...bins, 1), bw = (px1 - px0) / NB;
  ctx.fillStyle = th.bars;
  for (let i = 0; i < NB; i++) {
    const bh = (bins[i] / maxB) * (py1 - py0) * 0.26;
    ctx.fillRect(px0 + i * bw + 1, py1 - bh, Math.max(1, bw - 2), bh);
  }

  ctx.font = '11px -apple-system,Segoe UI,sans-serif'; ctx.lineWidth = 1;
  for (let g = 0; g <= 4; g++) {
    const gy = ymin + (ymax - ymin) * g / 4;
    ctx.strokeStyle = cBorder; ctx.globalAlpha = (!adj && g === 0) ? 0.6 : 0.26;
    ctx.beginPath(); ctx.moveTo(px0, Y(gy)); ctx.lineTo(px1, Y(gy)); ctx.stroke();
    ctx.globalAlpha = 1; ctx.fillStyle = cFaint; ctx.textAlign = 'right';
    ctx.fillText(adjM ? fmtDelta(gy, adjM)
      : (ymax > 1.5 || ymin < 0) ? gy.toFixed(1) : Math.round(gy * 100) + '%', px0 - 6, Y(gy) + 3);
  }
  if (adj) {   // the reference the whole view is a distance from
    ctx.strokeStyle = th.text; ctx.globalAlpha = 0.5; ctx.lineWidth = 1.5;
    ctx.setLineDash([4, 3]);
    ctx.beginPath(); ctx.moveTo(px0, Y(0)); ctx.lineTo(px1, Y(0)); ctx.stroke();
    ctx.setLineDash([]); ctx.globalAlpha = 1; ctx.lineWidth = 1;
    ctx.fillStyle = cFaint; ctx.textAlign = 'left';
    ctx.fillText('my average', px0 + 6, Y(0) - 5);
  }
  ctx.textAlign = 'center'; ctx.fillStyle = cFaint;
  for (let i = 0; i <= 4; i++) {
    const v = xmin + (xmax - xmin) * i / 4;
    ctx.fillText(byDate ? fmtDay(v) : String(Math.round(v)), X(v), py1 + 16);
  }
  ctx.fillText(byDate ? 'date' : 'questions played', (px0 + px1) / 2, py1 + 32);
  if (byDate) {   // one tick per session
    let last = null;
    ctx.strokeStyle = cBorder; ctx.globalAlpha = 0.3;
    for (const r of data) {
      const d = new Date(r.ts).toDateString();
      if (d === last) continue;
      last = d;
      ctx.beginPath(); ctx.moveTo(X(r.ts), py1); ctx.lineTo(X(r.ts), py1 - 5); ctx.stroke();
    }
    ctx.globalAlpha = 1;
  }

  for (const s0 of series) {
    if (!s0.pts.length || s0.off) continue;
    const s = { ...s0, col: th.hue(s0.col) };
    if (s.band) {
      ctx.fillStyle = s.col + '22'; ctx.beginPath();
      s.pts.forEach((p, i) => { ctx[i ? 'lineTo' : 'moveTo'](X(xof(p)), Y(p.hi)); });
      for (let i = s.pts.length - 1; i >= 0; i--) ctx.lineTo(X(xof(s.pts[i])), Y(s.pts[i].lo));
      ctx.closePath(); ctx.fill();
    }
    ctx.strokeStyle = s.col; ctx.lineWidth = s.dash ? 1.8 : 2.2;
    ctx.setLineDash(s.dash ? [5, 4] : []); ctx.lineJoin = 'round';
    ctx.beginPath();
    s.pts.forEach((p, i) => { ctx[i ? 'lineTo' : 'moveTo'](X(xof(p)), Y(p.v)); });
    ctx.stroke(); ctx.setLineDash([]);
    const e = s.pts[s.pts.length - 1];
    ctx.beginPath(); ctx.arc(X(xof(e)), Y(e.v), 4, 0, 6.2832);
    ctx.fillStyle = s.col; ctx.fill();
    ctx.lineWidth = 2; ctx.strokeStyle = th.ring; ctx.stroke();
  }
  progGeom = { X, Y, xof, series, px0, px1, byDate, xmin, xmax };

  if (progHover != null && progHover >= px0 && progHover <= px1) {
    const xv = xmin + (progHover - px0) / (px1 - px0) * (xmax - xmin);
    ctx.strokeStyle = cFaint; ctx.globalAlpha = 0.5; ctx.setLineDash([3, 3]);
    ctx.beginPath(); ctx.moveTo(X(xv), py0); ctx.lineTo(X(xv), py1); ctx.stroke();
    ctx.setLineDash([]); ctx.globalAlpha = 1;
    for (const s of series) {
      if (s.off) continue;
      const p = nearestPt(s.pts, xv, xof); if (!p) continue;
      ctx.beginPath(); ctx.arc(X(xof(p)), Y(p.v), 4.5, 0, 6.2832);
      ctx.fillStyle = th.hue(s.col); ctx.fill();
      ctx.lineWidth = 2; ctx.strokeStyle = th.ring; ctx.stroke();
    }
  }
  ctx.strokeStyle = cBorder; ctx.globalAlpha = 0.6; ctx.lineWidth = 1;
  ctx.beginPath(); ctx.moveTo(px0, py0); ctx.lineTo(px0, py1); ctx.lineTo(px1, py1); ctx.stroke();
  ctx.globalAlpha = 1;

  const leg = $('proglegend');
  if (leg) leg.innerHTML = series.length < 2 ? '' : series.map(s =>
    '<button class="legitem' + (s.off ? ' off' : '') + '" data-leg="'
    + esc(String(s.label)).replace(/"/g, '&quot;') + '">'
    + '<span class="sw' + (s.dash ? ' dash' : '') + '" style="'
    + (s.dash ? 'border-color:' + th.hue(s.col) : 'background:' + th.hue(s.col)) + '"></span>'
    + esc(String(s.label)) + (s.dash ? ' acc' : '') + '</button>').join('');
  const note = $('prognote');
  if (!note) return;
  const split = progState.split !== 'none';
  const parts = [];
  if (split) {
    const s = splitGroups(data);
    parts.push('One line per ' + SPLIT_LABEL[progState.split].toLowerCase() + ', '
      + METRIC_LBL[splitMetric()].toLowerCase() + ', rolled over each line’s own share of '
      + progWindow(data.length) + ' questions.');
    if (s && s.dropped) parts.push(s.dropped + ' more past the ' + SPLIT_MAX + '-line cap are not drawn.');
    if (s && s.thin) parts.push(s.thin + ' under ' + SPLIT_MIN_N + ' questions are too thin to plot.');
    if (!series.length) parts.push('Nothing in scope has ' + SPLIT_MIN_N + '+ questions at this split.');
    parts.push('Click the legend to hide a line.');
  } else if (adj) {
    parts.push(!series.length
      ? 'Pin rows in the Breakdown to compare them against your average.'
      : 'Each line is a pinned row against what its difficulty and date predicted.');
  } else {
    parts.push(progState.wmax
      ? 'Running average over the whole scope (' + data.length + ' questions).'
      : 'Rolling average over the last ' + progWindow(data.length) + ' questions in scope.');
    parts.push(progState.pins.length ? 'Dashed: pinned breakdown rows.' : 'Band: 95% interval.');
  }
  if (adj) parts.push('Zero is your own average, once difficulty and date are accounted for.');
  if (!split) parts.push('Faint bars: how much you played.');
  note.textContent = parts.join(' ');
}

// One sparkline per breakdown row: the same rolling accuracy, sized to the
// row's own history so short rows aren't drawn as a flat line.
function drawSpark(el, rows) {
  if (!el || !el.getContext) return;
  const dpr = window.devicePixelRatio || 1;
  const W = el.clientWidth || 96, H = el.clientHeight || 22;
  if (!W || !H) return;
  el.width = Math.round(W * dpr); el.height = Math.round(H * dpr);
  const ctx = el.getContext('2d');
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  ctx.clearRect(0, 0, W, H);
  const pts = rollup(rows, Math.min(30, Math.max(10, Math.floor(rows.length / 4))), 'acc');
  if (pts.length < 3) return;
  const x0 = pts[0].i, x1 = pts[pts.length - 1].i;
  const X = i => 2 + (i - x0) / Math.max(1, x1 - x0) * (W - 8);
  const Y = v => (H - 3) - v * (H - 7);
  const th = chartTheme();
  ctx.strokeStyle = th.grid; ctx.globalAlpha = 0.6; ctx.lineWidth = 1;
  ctx.beginPath(); ctx.moveTo(2, Y(0.5)); ctx.lineTo(W - 4, Y(0.5)); ctx.stroke();
  ctx.globalAlpha = 1;
  const pin = progState.pins.indexOf(el.dataset.k);
  const col = th.hue(pin >= 0 ? SERIES_COLS[pin % SERIES_COLS.length] : '#9aa0a7');
  ctx.strokeStyle = col; ctx.lineWidth = 1.6; ctx.lineJoin = 'round';
  ctx.beginPath();
  pts.forEach((p, i) => { ctx[i ? 'lineTo' : 'moveTo'](X(p.i), Y(p.v)); });
  ctx.stroke();
  const e = pts[pts.length - 1];
  ctx.beginPath(); ctx.arc(X(e.i), Y(e.v), 2.4, 0, 6.2832);
  ctx.fillStyle = col; ctx.fill();
}

/* Controls repaint the canvas in place rather than re-rendering the stats
   body — a full re-render would rebuild the table and steal focus from the
   window field mid-keystroke. Only pinning, which changes the table, calls
   renderStats. */
let progResizeBound = false;
function wireProgress(data, spark) {
  const cv = $('progcanvas');
  if (cv) {
    drawProgress(data);
    const at = clientX => {
      const r = cv.getBoundingClientRect();
      progHover = clientX - r.left;
      drawProgress(data);
      showProgTip(cv);
    };
    cv.addEventListener('mousemove', e => at(e.clientX));
    cv.addEventListener('touchmove', e => { if (e.touches[0]) at(e.touches[0].clientX); });
    const off = () => {
      progHover = null;
      const t = $('progtip'); if (t) t.style.opacity = 0;
      drawProgress(data);
    };
    cv.addEventListener('mouseleave', off);
    cv.addEventListener('touchend', off);
    if (!progResizeBound) {
      progResizeBound = true;
      window.addEventListener('resize', () => {
        if ($('view-stats') && $('view-stats').style.display !== 'none') drawProgress(scopedLog());
      });
    }
  }
  const leg = $('proglegend');
  if (leg) leg.addEventListener('click', e => {
    const b = e.target.closest('.legitem');
    if (!b || !b.dataset.leg) return;
    const k = b.dataset.leg;
    if (progState.hidden.has(k)) progState.hidden.delete(k);
    else progState.hidden.add(k);
    drawProgress(data);
  });
  const ctl = $('progctl');
  if (ctl) {
    ctl.addEventListener('click', e => {
      const b = e.target.closest('.dimbtn'); if (!b) return;
      if (b.dataset.px) {
        progState.x = b.dataset.px;
        for (const o of ctl.querySelectorAll('[data-px]')) o.classList.toggle('on', o === b);
      } else if (b.dataset.pm) {
        const m = b.dataset.pm;
        if (progState.metrics.has(m)) { if (progState.metrics.size > 1) progState.metrics.delete(m); }
        else progState.metrics.add(m);
        for (const o of ctl.querySelectorAll('[data-pm]'))
          o.classList.toggle('on', progState.metrics.has(o.dataset.pm));
      } else if (b.dataset.ps) {
        progState.split = b.dataset.ps;
        progState.hidden.clear();
        for (const o of ctl.querySelectorAll('[data-ps]')) o.classList.toggle('on', o === b);
      } else if (b.dataset.pb) {
        progState.base = b.dataset.pb;
        for (const o of ctl.querySelectorAll('[data-pb]')) o.classList.toggle('on', o === b);
      } else if (b.id === 'progmax') {
        progState.wmax = !progState.wmax;
        clampWindow(data.length);
        b.classList.toggle('on', progState.wmax);
        $('progwin').disabled = progState.wmax;
        $('progwin').value = progState.W;
        $('progwinn').value = progState.W;
      } else return;
      drawProgress(data);
    });
    const setWin = (v, skipField) => {
      progState.wmax = false;
      progState.W = Math.round(v) || WIN_MIN;
      clampWindow(data.length);
      $('progwin').value = progState.W;
      $('progwin').disabled = false;
      if (!skipField) $('progwinn').value = progState.W;
      $('progmax').classList.remove('on');
      drawProgress(data);
    };
    $('progwin').addEventListener('input', function () { setWin(+this.value); });
    // while typing, leave the field alone until the value is usable
    $('progwinn').addEventListener('input', function () {
      const v = +this.value;
      if (this.value === '' || isNaN(v) || v < WIN_MIN) return;
      setWin(v, true);
    });
    $('progwinn').addEventListener('change', function () { setWin(+this.value); });
  }
  if (!spark) return;
  for (const el of document.querySelectorAll('canvas.spark')) {
    const k = spark.keys[+el.dataset.si];
    const rows = spark.map.get(k);
    if (!rows) continue;
    el.dataset.k = k;
    drawSpark(el, rows);
    el.onclick = () => {
      const i = progState.pins.indexOf(k);
      if (i >= 0) progState.pins.splice(i, 1);
      else if (progState.pins.length < PROG_MAX_PINS) progState.pins.push(k);
      else return;
      renderStats();
    };
  }
}

function showProgTip(cv) {
  const tip = $('progtip');
  if (!tip || !progGeom || progHover == null || progHover < progGeom.px0 || progHover > progGeom.px1) {
    if (tip) tip.style.opacity = 0;
    return;
  }
  const g = progGeom;
  const xv = g.xmin + (progHover - g.px0) / (g.px1 - g.px0) * (g.xmax - g.xmin);
  const at = [];
  for (const s of g.series) {
    if (s.off) continue;
    const p = nearestPt(s.pts, xv, g.xof);
    if (p) at.push({ s, p });
  }
  if (!at.length) { tip.style.opacity = 0; return; }
  tip.innerHTML = '<div class="tth">'
    + (g.byDate ? fmtDay(at[0].p.ts) : 'question ' + (at[0].p.i + 1)) + '</div>'
    + at.map(o => '<div class="ttr"><i style="color:' + chartTheme().hue(o.s.col) + '">' + esc(o.s.label)
      + '</i><span>' + (o.s.adj ? fmtDelta(o.p.v, STRENGTH_METRIC[o.s.metric]) : fmtPct(o.p.v))
      + '</span></div>').join('');
  const w = tip.offsetWidth || 150;
  tip.style.left = Math.min(cv.clientWidth - w - 6, Math.max(6, progHover + 16)) + 'px';
  tip.style.top = '16px';
  tip.style.opacity = 1;
}

/* ---------- difficulty-adjusted baseline ----------
   Raw accuracy per category ranks your categories by what you PLAYED, not
   by how you played it. Three confounds: the difficulty each category was
   played at, when it was played (you improve over time), and how much.

   So fit one model over every attempt in scope:

       outcome ~ intercept + t + t^2 + difficulty + group

   Because difficulty and date enter the same way for every group, the group
   term is what is left once they are accounted for. Groups are effect-coded
   (the last one is minus the sum of the rest), which makes each term a
   deviation from YOUR average rather than from an arbitrary reference
   group, and that is the quantity being asked for.

   The reported number is an average marginal effect: swap the group in
   across your whole history and read the change in the metric's own units
   (accuracy points, or points per question). Groups too small to fit are
   pooled into one bucket that is estimated but not shown, so they still
   inform the difficulty and time terms.

   If Difficulty is one of the active breakdown dimensions it is dropped
   from the covariates, because the group term would otherwise be the same
   thing twice. */

const STRENGTH_MIN_GROUP = 25;   // below this a group is pooled, not shown
const STRENGTH_MIN_ROWS = 60;
const STRENGTH_MAX_GROUPS = 40;  // guard on the size of the linear system

const STRENGTH_METRIC = {
  acc: { label: 'Accuracy', unit: 'pp', binary: true, scale: 100,
         val: r => (r.res === 'C' ? 1 : 0), dec: 1 },
  ppq: { label: 'Points', unit: 'pts', binary: false, scale: 1,
         val: r => (r.res === 'C' ? (r.pow ? 15 : 10) : r.res === 'W' ? -5 : 0), dec: 2 },
};
const fmtDelta = (v, m) => (v >= 0 ? '+' : '−')
  + Math.abs(v * m.scale).toFixed(m.dec);

// Gauss-Jordan with partial pivoting. p is ~10-40 here, so a dense solve is
// the right tool and a decomposition would only add code.
function solveDense(A, b) {
  const n = A.length, m = A.map((r, i) => r.concat([b[i]]));
  for (let c = 0; c < n; c++) {
    let piv = c;
    for (let r = c + 1; r < n; r++) if (Math.abs(m[r][c]) > Math.abs(m[piv][c])) piv = r;
    const t = m[c]; m[c] = m[piv]; m[piv] = t;
    if (Math.abs(m[c][c]) < 1e-12) continue;
    for (let r = 0; r < n; r++) {
      if (r === c) continue;
      const f = m[r][c] / m[c][c];
      for (let k = c; k <= n; k++) m[r][k] -= f * m[c][k];
    }
  }
  return m.map((r, i) => r[n] / (m[i][i] || 1e-12));
}
function invDense(A) {
  const n = A.length, cols = [];
  for (let j = 0; j < n; j++) {
    const e = new Array(n).fill(0); e[j] = 1;
    cols.push(solveDense(A.map(r => r.slice()), e));
  }
  return A.map((_, i) => cols.map(col => col[i]));
}
const sigmoid = z => 1 / (1 + Math.exp(-z));

function fitOLS(X, y, ridge) {
  const n = X.length, p = X[0].length, H = [], g = new Array(p).fill(0);
  for (let j = 0; j < p; j++) { H.push(new Array(p).fill(0)); H[j][j] = ridge; }
  for (let i = 0; i < n; i++)
    for (let j = 0; j < p; j++) {
      g[j] += X[i][j] * y[i];
      for (let l = j; l < p; l++) H[j][l] += X[i][j] * X[i][l];
    }
  for (let j = 0; j < p; j++) for (let l = 0; l < j; l++) H[j][l] = H[l][j];
  const b = solveDense(H.map(r => r.slice()), g);
  let sse = 0;
  for (let i = 0; i < n; i++) {
    let e = 0;
    for (let j = 0; j < p; j++) e += X[i][j] * b[j];
    sse += (y[i] - e) * (y[i] - e);
  }
  const s2 = sse / Math.max(1, n - p), Hi = invDense(H);
  return { b, cov: Hi.map(r => r.map(v => v * s2)) };
}
function fitLogitIRLS(X, y, ridge) {
  const n = X.length, p = X[0].length, b = new Array(p).fill(0);
  let H = null;
  for (let it = 0; it < 40; it++) {
    const g = new Array(p).fill(0);
    H = [];
    for (let j = 0; j < p; j++) { H.push(new Array(p).fill(0)); H[j][j] = ridge; }
    for (let i = 0; i < n; i++) {
      let eta = 0;
      for (let j = 0; j < p; j++) eta += X[i][j] * b[j];
      const mu = sigmoid(eta), w = Math.max(mu * (1 - mu), 1e-6), res = y[i] - mu;
      for (let j = 0; j < p; j++) {
        g[j] += X[i][j] * res;
        for (let l = j; l < p; l++) H[j][l] += w * X[i][j] * X[i][l];
      }
    }
    for (let j = 0; j < p; j++) for (let l = 0; l < j; l++) H[j][l] = H[l][j];
    const d = solveDense(H.map(r => r.slice()), g);
    let step = 0;
    for (let j = 0; j < p; j++) { b[j] += d[j]; step += Math.abs(d[j]); }
    if (step < 1e-9) break;
  }
  return { b, cov: invDense(H) };
}

// The fit is the expensive part of the stats view, and the chart's window
// slider repaints on every drag, so it is cached against everything that
// could change it.
let strengthCache = { key: null, out: null };
function strengthKey(data, metric, dim) {
  return [metric, dim || DIM_ORDER.filter(d => statsDims.has(d)).join(','), data.length,
    data.length ? data[0].ts + '-' + data[data.length - 1].ts : '0',
    DIM_ORDER.map(f => [...statsScope[f]].sort().join('+')).join('/')].join('|');
}

/* Returns { effects, expect, adjDiff, pooled } or null when the scope is too
   thin to fit. `expect` is aligned 1:1 with `data`: the metric this attempt
   would be expected to yield from difficulty and date alone, with the group
   term removed. Rolling the residual gives a group's advantage over time. */
function strengthModel(data, metric, dim) {
  const key = strengthKey(data, metric, dim);
  if (strengthCache.key === key) return strengthCache.out;
  const out = buildStrength(data, metric, dim);
  strengthCache = { key, out };
  return out;
}
function buildStrength(data, metric, dim) {
  const M = STRENGTH_METRIC[metric];
  if (!M || data.length < STRENGTH_MIN_ROWS) return null;
  // group every row; anything too small to estimate joins one pooled bucket
  const keyOf = dim ? DIMS[dim] : compositeKey;
  const raw = data.map(keyOf);
  const counts = new Map();
  for (const k of raw) if (k != null) counts.set(k, (counts.get(k) || 0) + 1);
  const shown = [...counts.entries()].filter(([, n]) => n >= STRENGTH_MIN_GROUP)
    .map(([k]) => k).sort();
  if (shown.length < 2 || shown.length > STRENGTH_MAX_GROUPS) return null;
  // U+0001 cannot occur in a composite key, so the pooled bucket can never
  // collide with a real group name.
  const POOL = '\u0001other';
  const gOf = raw.map(k => (k != null && counts.get(k) >= STRENGTH_MIN_GROUP) ? k : POOL);
  // The pooled bucket only becomes a group if something landed in it. An
  // empty group would leave the effect-coding columns summing to the
  // intercept, which is exactly collinear and makes every variance garbage.
  const nPooled = gOf.reduce((a, g) => a + (g === POOL ? 1 : 0), 0);
  const groups = nPooled ? shown.concat([POOL]) : shown.slice();
  const gi = new Map(groups.map((g, i) => [g, i]));
  const k = groups.length;

  // difficulty is dropped when the breakdown already splits on it, or when
  // the scope has pinned it to a single value
  const diffs = [...new Set(data.map(r => r.diff).filter(d => d != null))].sort();
  const adjDiff = (dim ? dim !== 'diff' : !statsDims.has('diff')) && diffs.length > 1;
  const dCols = adjDiff ? diffs.slice(1) : [];

  const n = data.length;
  const X = new Array(n);
  for (let i = 0; i < n; i++) {
    // time is centred so the linear and quadratic terms are not nearly
    // the same column, which would leave the system badly conditioned
    const t = i / Math.max(1, n - 1) - 0.5;
    const row = [1, t, t * t - 1 / 12];
    for (const d of dCols) row.push(data[i].diff === d ? 1 : 0);
    const g = gi.get(gOf[i]);
    for (let j = 0; j < k - 1; j++) row.push(g === k - 1 ? -1 : (g === j ? 1 : 0));
    X[i] = row;
  }
  const nFixed = 3 + dCols.length;
  const y = data.map(M.val);
  const fit = M.binary ? fitLogitIRLS(X, y, 1e-3) : fitOLS(X, y, 1e-3);
  if (fit.b.some(v => !isFinite(v))) return null;

  // Effect coding gives the k-1 free terms; the last group is minus their
  // sum, and the variance of that sum is the sum of its covariance block.
  const nc = k - 1;
  const gam = [], Cf = [];
  for (let j = 0; j < nc; j++) gam.push(fit.b[nFixed + j]);
  let s = 0;
  for (let a = 0; a < nc; a++) s += gam[a];
  gam.push(-s);
  // full k x k covariance of the group terms, via L = [I ; -1]
  const Lrow = (a) => (i) => (a < nc ? (a === i ? 1 : 0) : -1);
  for (let a = 0; a < k; a++) {
    Cf.push([]);
    for (let b = 0; b < k; b++) {
      let acc = 0;
      const la = Lrow(a), lb = Lrow(b);
      for (let i = 0; i < nc; i++) {
        const lai = la(i); if (!lai) continue;
        for (let j = 0; j < nc; j++) {
          const lbj = lb(j); if (!lbj) continue;
          acc += lai * fit.cov[nFixed + i][nFixed + j] * lbj;
        }
      }
      Cf[a].push(acc);
    }
  }
  // Effect coding centres on the UNWEIGHTED mean across groups. Re-centre on
  // the size-weighted mean instead, so an estimate reads against the average
  // you actually posted, which is what the headline tile shows and what the
  // section claims. The contrast is (e_g - w), so its variance comes from
  // the same covariance block.
  const w = groups.map(g => (g === POOL ? nPooled : counts.get(g)) / n);
  let gbar = 0;
  for (let a = 0; a < k; a++) gbar += w[a] * gam[a];
  let wCw = 0;
  for (let a = 0; a < k; a++) for (let b = 0; b < k; b++) wCw += w[a] * w[b] * Cf[a][b];
  const varOf = idx => {
    let cross = 0;
    for (let b = 0; b < k; b++) cross += w[b] * Cf[idx][b];
    return Math.max(Cf[idx][idx] - 2 * cross + wCw, 0);
  };

  // prediction with the group term replaced by the weighted-average group,
  // i.e. what an average you would have been expected to score here
  const eta0 = new Float64Array(n);
  for (let i = 0; i < n; i++) {
    let e = gbar;
    for (let j = 0; j < nFixed; j++) e += X[i][j] * fit.b[j];
    eta0[i] = e;
  }
  const expect = new Float64Array(n);
  let baseSum = 0, densSum = 0;
  for (let i = 0; i < n; i++) {
    const p = M.binary ? sigmoid(eta0[i]) : eta0[i];
    expect[i] = p;
    baseSum += p;
    if (M.binary) densSum += p * (1 - p);
  }
  const base = baseSum / n, dens = M.binary ? densSum / n : 1;

  const effects = [];
  groups.forEach((g, idx) => {
    if (g === POOL) return;
    const d = gam[idx] - gbar;           // this group against the average you
    let est;
    if (M.binary) {
      let sum = 0;
      for (let i = 0; i < n; i++) sum += sigmoid(eta0[i] + d);
      est = sum / n - base;
    } else est = d;
    const se = Math.sqrt(varOf(idx)) * dens;
    effects.push({ k: g, n: counts.get(g), est, se,
      lo: est - 1.96 * se, hi: est + 1.96 * se, sig: Math.abs(est) > 1.96 * se });
  });
  effects.sort((a, b) => b.est - a.est);
  return { effects, expect, adjDiff, pooled: nPooled };
}

// sortable stat table. cols: seen, acc, cel, neg. weakest metric first.
function statTable(rows, opts) {
  opts = opts || {};
  rows = rows.filter(r => r.n >= (opts.min || 1));
  if (!rows.length) return '<div class="statnote">Not enough data yet.</div>';
  const col = statsSort.col, dir = statsSort.dir;
  rows.sort((a, b) => {
    let va = a[col], vb = b[col];
    if (va == null) va = dir > 0 ? Infinity : -Infinity;
    if (vb == null) vb = dir > 0 ? Infinity : -Infinity;
    return dir * (va - vb) || b.n - a.n;
  });
  const arrow = c => statsSort.col === c ? (statsSort.dir > 0 ? ' ▲' : ' ▼') : '';
  const th = (c, label) => '<th class="sorth" data-col="' + c + '">' + label + arrow(c) + '</th>';
  // The Trend column addresses rows by index: composite keys are NUL-joined
  // and can't ride in an attribute. opts.spark.keys is filled in row order.
  const spark = opts.spark || null;
  let h = '<table class="acc"><tr><th>' + (opts.label || '') + '</th>'
    + th('n', 'Seen') + th('acc', 'Accuracy') + th('cel', 'Celerity')
    + th('neg', 'Neg') + (spark ? '<th class="sparkhead">Trend</th>' : '') + '<th></th></tr>';
  for (const r of rows) {
    const pin = spark ? progState.pins.indexOf(r.k) : -1;
    h += '<tr' + (pin >= 0 ? ' class="pinned" style="--pincol:' + chartTheme().hue(SERIES_COLS[pin % SERIES_COLS.length]) + '"' : '')
      + '><td class="name">' + (opts.name ? opts.name(r.k) : esc(r.k)) + '</td>'
      + '<td>' + r.n + '</td>'
      + '<td><span class="bar"><i style="width:' + Math.round(r.acc * 100) + '%;background:' + pctCol(r.acc) + '"></i></span><span class="pct">' + fmtPct(r.acc) + '</span></td>'
      + '<td>' + (r.cel == null ? '<span class="pct" style="color:var(--faint)">—</span>'
          : '<span class="bar"><i style="width:' + Math.round(r.cel * 100) + '%;background:' + pctCol(r.cel) + '"></i></span><span class="pct">' + fmtPct(r.cel) + '</span>') + '</td>'
      + '<td class="pct">' + fmtPct(r.neg) + '</td>';
    if (spark) {
      h += '<td class="sparkcell"><canvas class="spark" title="Plot on the progress chart" data-si="'
        + spark.keys.length + '"></canvas></td>';
      spark.keys.push(r.k);
    }
    h += '<td>' + (opts.action ? opts.action(r.k) : '') + '</td></tr>';
  }
  return '<div class="tablewrap">' + h + '</table></div>';
}

function trendBlock(data) {
  // last 50 vs prior 50 attempts: accuracy + celerity deltas
  if (data.length < 20) return '';
  const N = Math.min(50, Math.floor(data.length / 2));
  const recent = data.slice(-N), prior = data.slice(-2 * N, -N);
  const acc = a => a.filter(r => r.res === 'C').length / a.length;
  const cel = a => { const b = a.filter(r => r.res === 'C' && r.bf != null); return b.length ? b.reduce((s, r) => s + (1 - r.bf), 0) / b.length : null; };
  const dAcc = acc(recent) - acc(prior), dCel = (cel(recent) || 0) - (cel(prior) || 0);
  const arrow = d => d > 0.01 ? '<span style="color:var(--good)">▲ ' + Math.round(d * 100) + '%</span>' : d < -0.01 ? '<span style="color:var(--bad)">▼ ' + Math.round(-d * 100) + '%</span>' : '<span style="color:var(--faint)">flat</span>';
  return '<div class="statnote">Trend (last ' + N + ' vs prior ' + N + '): accuracy ' + arrow(dAcc) + ' · celerity ' + arrow(dCel) + '</div>';
}

/* ---------- buzz calibration: accuracy vs buzz depth ----------
   A fitted logistic curve P(correct)=sigmoid(a+b·depth) with a 95% band,
   over the empirical per-band rates. Fitting (not interpolating) is what
   keeps it stable on the sparse per-user history; the band widens honestly
   where data is thin, and below ~40 buzzes we show nothing but a nudge. */
const CALIB_MIN = 40;
function calibrationBlock(data) {
  const buzzed = data.filter(r => r.bf != null);
  if (buzzed.length < 12) return '';
  let h = '<h2 class="sechead">Buzz calibration</h2><div class="statnote">Accuracy by buzz depth. Curve: fitted trend. Band: 95% uncertainty. Dots: your rate per depth band. Faint bars: <b style="color:var(--muted)">where you tend to buzz</b>.</div>';
  if (buzzed.length < CALIB_MIN)
    return h + '<div class="statnote" style="margin-top:-0.7rem">The curve needs about ' + CALIB_MIN + ' buzzes to fit; this scope has ' + buzzed.length + '.</div>';
  return h + '<canvas id="calibcanvas" width="720" height="280" class="calibcv"></canvas>';
}

// logistic regression P(correct)=sigmoid(a+b·depth) via IRLS, + covariance
function logisticFit(pts) {
  let a = 0, b = 0; const ridge = 1e-3;
  for (let it = 0; it < 30; it++) {
    let g0 = 0, g1 = 0, h00 = ridge, h01 = 0, h11 = ridge;
    for (const p of pts) { const eta = a + b * p.x, pr = 1 / (1 + Math.exp(-eta)), w = Math.max(pr * (1 - pr), 1e-6); g0 += p.y - pr; g1 += (p.y - pr) * p.x; h00 += w; h01 += w * p.x; h11 += w * p.x * p.x; }
    const det = h00 * h11 - h01 * h01; if (Math.abs(det) < 1e-12) break;
    const d0 = (h11 * g0 - h01 * g1) / det, d1 = (h00 * g1 - h01 * g0) / det; a += d0; b += d1;
    if (Math.abs(d0) + Math.abs(d1) < 1e-8) break;
  }
  let h00 = ridge, h01 = 0, h11 = ridge;
  for (const p of pts) { const eta = a + b * p.x, pr = 1 / (1 + Math.exp(-eta)), w = Math.max(pr * (1 - pr), 1e-6); h00 += w; h01 += w * p.x; h11 += w * p.x * p.x; }
  const det = h00 * h11 - h01 * h01;
  return { a, b, c00: h11 / det, c01: -h01 / det, c11: h00 / det };
}
function calibPred(fit, x) {
  const eta = fit.a + fit.b * x;
  const se = Math.sqrt(Math.max(fit.c00 + 2 * fit.c01 * x + fit.c11 * x * x, 0));
  const s = z => 1 / (1 + Math.exp(-z));
  return { p: s(eta), lo: s(eta - 1.96 * se), hi: s(eta + 1.96 * se) };
}
function drawCalib(data) {
  const cv = $('calibcanvas'); if (!cv || !cv.getContext) return;
  const buzzed = data.filter(r => r.bf != null); if (buzzed.length < CALIB_MIN) return;
  const ctx = cv.getContext('2d'); const W = cv.width, H = cv.height; ctx.clearRect(0, 0, W, H);
  const L = 46, R = 14, T = 16, B = 36, px0 = L, px1 = W - R, py0 = T, py1 = H - B;
  const X = x => px0 + x * (px1 - px0), Y = y => py1 - y * (py1 - py0);
  const th = chartTheme();
  const cBorder = th.grid, cFaint = th.faint, cAccent = th.hue('#6b9eff'), cText = th.text;
  const pcol = v => th.hue(v < 0.5 ? '#e0655f' : v < 0.75 ? '#e8b04a' : '#5dbb7a');
  // histogram — where you buzz (own scale, subtle)
  const NB = 12, bins = new Array(NB).fill(0);
  for (const r of buzzed) bins[Math.min(NB - 1, Math.floor(r.bf * NB))]++;
  const maxB = Math.max(...bins, 1);
  ctx.fillStyle = th.bars;
  for (let i = 0; i < NB; i++) { const bw = (px1 - px0) / NB, bh = (bins[i] / maxB) * (py1 - py0) * 0.42; ctx.fillRect(px0 + i * bw + 1, py1 - bh, bw - 2, bh); }
  // grid + labels
  ctx.font = '11px -apple-system,Segoe UI,sans-serif'; ctx.lineWidth = 1;
  for (const gy of [0, 0.25, 0.5, 0.75, 1]) { ctx.strokeStyle = cBorder; ctx.globalAlpha = gy === 0 ? 0.6 : 0.28; ctx.beginPath(); ctx.moveTo(px0, Y(gy)); ctx.lineTo(px1, Y(gy)); ctx.stroke(); ctx.globalAlpha = 1; ctx.fillStyle = cFaint; ctx.textAlign = 'right'; ctx.fillText(Math.round(gy * 100) + '%', px0 - 6, Y(gy) + 3); }
  ctx.textAlign = 'center'; ctx.fillStyle = cFaint;
  for (const gx of [0, 0.25, 0.5, 0.75, 1]) ctx.fillText(Math.round(gx * 100) + '%', X(gx), py1 + 16);
  ctx.fillText('buzz depth  (0% = start of question → 100% = end)', (px0 + px1) / 2, py1 + 30);
  // fitted curve + band
  const fit = logisticFit(buzzed.map(r => ({ x: r.bf, y: r.res === 'C' ? 1 : 0 })));
  const xs = []; for (let i = 0; i <= 60; i++) xs.push(i / 60);
  const pr = xs.map(x => calibPred(fit, x));
  ctx.fillStyle = cAccent + '24'; ctx.beginPath();
  xs.forEach((x, i) => { const p = ctx[i ? 'lineTo' : 'moveTo'](X(x), Y(pr[i].hi)); });
  for (let i = xs.length - 1; i >= 0; i--) ctx.lineTo(X(xs[i]), Y(pr[i].lo));
  ctx.closePath(); ctx.fill();
  ctx.strokeStyle = cAccent; ctx.lineWidth = 2.2; ctx.beginPath();
  xs.forEach((x, i) => { ctx[i ? 'lineTo' : 'moveTo'](X(x), Y(pr[i].p)); }); ctx.stroke();
  // empirical dots per depth band (skip bands with <3 buzzes)
  const NBK = 5;
  for (let bi = 0; bi < NBK; bi++) {
    const lo = bi / NBK, hi = (bi + 1) / NBK, cx = (lo + hi) / 2;
    const bd = buzzed.filter(r => r.bf >= lo && (bi === NBK - 1 ? r.bf <= hi : r.bf < hi));
    if (bd.length < 3) continue;
    const acc = bd.filter(r => r.res === 'C').length / bd.length, rad = Math.min(9, 3.5 + Math.sqrt(bd.length));
    ctx.beginPath(); ctx.arc(X(cx), Y(acc), rad, 0, 6.2832); ctx.fillStyle = pcol(acc); ctx.globalAlpha = 0.92; ctx.fill(); ctx.globalAlpha = 1;
    ctx.lineWidth = 1.5; ctx.strokeStyle = th.ring; ctx.stroke();
    ctx.fillStyle = cText; ctx.textAlign = 'center'; ctx.font = '10px -apple-system,sans-serif'; ctx.fillText(bd.length + '', X(cx), Y(acc) - rad - 4);
  }
  // axis frame
  ctx.strokeStyle = cBorder; ctx.globalAlpha = 0.6; ctx.lineWidth = 1; ctx.beginPath(); ctx.moveTo(px0, py0); ctx.lineTo(px0, py1); ctx.lineTo(px1, py1); ctx.stroke(); ctx.globalAlpha = 1;
}

function exposureBlock(data) {
  const seenAns = new Set(data.map(r => r.ans).filter(Boolean)).size;
  const seenSec = new Set(data.map(r => r.section).filter(Boolean)).size;
  const totSec = (CAT.section_values || []).length;
  return '<div class="statnote">Exposure: <b>' + seenAns + '</b> distinct answerlines seen · <b>' + seenSec + '</b> of ' + totSec + ' groups touched.</div>';
}

function renderStats() {
  const g = $('statgrid'); const body = $('statbody');
  if (!CAT) {   // topic links need TOPICS; wait for boot
    body.innerHTML = '<div class="empty">Loading&hellip;</div>';
    return;
  }
  const n = LOG.length;
  if (!n) {
    g.innerHTML = '';
    body.innerHTML = '<div class="empty">No history yet.</div>';
    $('statnote').textContent = '';
    return;
  }
  const data = scopedLog();
  const dn = data.length;
  const c = data.filter(r => r.res === 'C').length;
  const negs = data.filter(r => r.res === 'W').length;
  const dead = data.filter(r => r.res === 'D').length;
  const celA = data.filter(r => r.res === 'C' && r.bf != null);
  const cel = celA.length ? celA.reduce((s, r) => s + (1 - r.bf), 0) / celA.length : null;
  const tile = (k, v) => '<div class="stat"><div class="k">' + k + '</div><div class="v">' + v + '</div></div>';
  g.innerHTML = tile('Questions', dn)
    + tile('Accuracy', dn ? Math.round(c / dn * 100) + '<small>%</small>' : '—')
    + tile('Celerity', cel == null ? '—' : Math.round(cel * 100) + '<small>%</small>')
    + tile('Neg rate', dn ? Math.round(negs / dn * 100) + '<small>%</small>' : '—')
    + tile('Dead', dn ? Math.round(dead / dn * 100) + '<small>%</small>' : '—');
  $('statnote').innerHTML = '<button class="btn primary" id="drillbtn">&#9654; Drill my weaknesses</button>'
    + ' <span style="color:var(--faint)">Celerity = how early you buzz on correct answers (higher = earlier).</span> '
    + '<button class="linkbtn" id="clearstats">Clear history</button>';
  $('drillbtn').onclick = () => {
    settings.drill = true; $('drill').checked = true; $('drillrow').style.display = '';
    rebuildQueue(); showView('play');
  };
  $('clearstats').onclick = () => { if (confirm('Clear all reader history?')) { LOG = []; saveLog(); HEARD_LOG = []; saveHeard(); renderStats(); rebuildQueue(); } };

  // Scope — one multi-select chip row per coarseness level; an empty row
  // means all. Subcategory/Group rows wait for a category pick so they
  // don't dump the whole taxonomy; their options follow the picked
  // categories (facetVals applies every OTHER facet).
  const escA = v => esc(v).replace(/"/g, '&quot;');
  let h = '<div class="scopebox">';
  for (const f of DIM_ORDER) {
    if (f === 'packet' && !oneSet()) continue;
    h += '<div class="facetrow"><span class="facetlbl">' + DIM_LABEL[f] + '</span>';
    if ((f === 'sub' || f === 'section') && !statsScope.cat.size && !statsScope[f].size) {
      h += '<span class="facetnote">pick a category first</span></div>';
      continue;
    }
    let vals = facetVals(f), more = 0;
    // sets: newest 8 plus anything picked, the rest behind "+N more"
    if (f === 'set' && !statsSetsAll && vals.length > 9) {
      const keep = vals.filter((v, i) => i < 8 || statsScope.set.has(v));
      more = vals.length - keep.length; vals = keep;
    }
    for (const v of vals)
      h += '<button class="chip' + (statsScope[f].has(v) ? ' on' : '') + '" data-facet="' + f
        + '" data-val="' + escA(v) + '">' + esc(f === 'diff' ? 'Diff ' + v : v) + '</button>';
    if (more) h += '<button class="linkbtn facetmore" id="sc-moresets">+' + more + ' more</button>';
    h += '</div>';
  }
  h += '<div class="scopefoot">' + dn + ' of ' + n + ' questions in scope'
    + (DIM_ORDER.some(f => statsScope[f].size)
        ? ' <button class="linkbtn" id="sc-reset">Reset</button>' : '')
    + '</div></div>';
  // one set in scope: its packet grid (every play of its questions counts)
  if (oneSet()) {
    const si = CAT.sets.findIndex(x => x.name === [...statsScope.set][0]);
    if (si >= 0) h += '<h2 class="sechead">' + esc(CAT.sets[si].name) + '</h2>' + setMapHtml(si, null, null, true);
  }
  h += trendBlock(data) + exposureBlock(data);
  h += progressBlock(data);
  // dimension toggles — the breakdown groups by every active dimension
  h += '<h2 class="sechead">Breakdown</h2>'
    + '<div class="statnote">Toggle dimensions to combine them. Columns sort, weakest first.</div>'
    + '<div class="dimsel" id="dimsel">';
  for (const d of DIM_ORDER)
    if (d !== 'packet' || oneSet())
      h += '<button class="dimbtn' + (statsDims.has(d) ? ' on' : '') + '" data-dim="' + d + '">' + DIM_LABEL[d] + '</button>';
  h += '</div>';
  const activeDims = DIM_ORDER.filter(d => statsDims.has(d));
  // rows behind each breakdown key, for the Trend sparklines
  const byKey = new Map();
  for (const r of data) {
    const k = compositeKey(r); if (k == null) continue;
    let a = byKey.get(k); if (!a) { a = []; byKey.set(k, a); }
    a.push(r);
  }
  // a pin whose key no longer exists (scope narrowed, dimensions changed)
  // is dropped rather than silently drawn as an empty series
  progState.pins = progState.pins.filter(k => byKey.has(k));
  const spark = data.length >= PROG_MIN_ROWS ? { map: byKey, keys: [] } : null;
  h += statTable(aggBy(compositeKey, data), {
    label: activeDims.map(d => DIM_LABEL[d]).join(' · '),
    min: statsDims.has('section') || activeDims.length > 1 ? 2 : 1,
    name: k => k.split(KEY_SEP).map((p, i, a) =>
      i < a.length - 1 ? '<span class="kpart">' + esc(p) + ' · </span>' : esc(p)).join(''),
    spark,
  });
  h += calibrationBlock(data);
  // weakest answerlines — the drill seed
  h += '<h2 class="sechead">Weakest answerlines</h2>'
    + '<div class="statnote">Individual answers you miss most, weakest first. Only answerlines you have seen more than '
    + (ANS_MIN - 1) + ' times, so one bad night does not put an answer on the list.</div>'
    + statTable(aggBy(r => r.ans, data), {
        label: 'Answerline', min: ANS_MIN,
        name: k => {
          const rec = data.find(r => r.ans === k);
          const disp = rec ? rec.aDisp : k;
          return rec && rec.t ? '<a href="output/' + esc(rec.t) + '/stock.html">' + esc(disp) + '</a>' : esc(disp);
        },
      });
  body.innerHTML = h;
  body.querySelector('.scopebox').addEventListener('click', e => {
    const c = e.target.closest('.chip'); if (!c) return;
    const s = statsScope[c.dataset.facet], v = c.dataset.val;
    if (s.has(v)) s.delete(v); else s.add(v);
    if (c.dataset.facet !== 'diff') pruneScope();
    renderStats();
  });
  if ($('sc-moresets')) $('sc-moresets').onclick = () => { statsSetsAll = true; renderStats(); };
  if ($('sc-reset')) $('sc-reset').onclick = () => { DIM_ORDER.forEach(f => statsScope[f].clear()); pruneScope(); renderStats(); };
  $('dimsel').addEventListener('click', e => {
    const b = e.target.closest('.dimbtn'); if (!b) return;
    const d = b.dataset.dim;
    if (statsDims.has(d)) { if (statsDims.size > 1) statsDims.delete(d); }
    else statsDims.add(d);
    renderStats();
  });
  for (const th of body.querySelectorAll('.sorth')) {
    th.onclick = () => {
      const c2 = th.dataset.col;
      if (statsSort.col === c2) statsSort.dir *= -1;
      else statsSort = { col: c2, dir: c2 === 'n' ? -1 : 1 };
      renderStats();
    };
  }
  drawCalib(data);   // paint the calibration canvas once it's in the DOM
  wireProgress(data, spark);
}

/* ---------- history view: searchable log of played questions ----------
   Every attempt in LOG, newest first, filtered by a free-text query over
   the answer, taxonomy, and set name. A row expands to the full question
   text + answerline, resolved lazily from the set shard (same path the
   reader itself uses), with a wiki link when the answer has a page. */
const HIST_PAGE = 50;
let histShown = HIST_PAGE;
function histSetName(id) {
  const r = ID2ROW.get(id);
  return r != null ? CAT.sets[CAT.tossups.set[r]].name : '';
}
// Played (LOG) and heard (HEARD_LOG) questions, oldest first.
function histAll() {
  return HEARD_LOG.length ? LOG.concat(HEARD_LOG).sort((a, b) => (a.ts || 0) - (b.ts || 0)) : LOG;
}
function histMatches() {
  const toks = $('histq').value.trim().toLowerCase().split(/\s+/).filter(Boolean);
  const all = histAll(), out = [];
  for (let i = all.length - 1; i >= 0; i--) {
    const rec = all[i];
    if (toks.length) {
      const hay = [rec.aDisp, rec.ans, rec.cat, rec.sub, rec.section, histSetName(rec.id)]
        .filter(Boolean).join(' ').toLowerCase();
      if (!toks.every(t => hay.includes(t))) continue;
    }
    out.push(rec);
  }
  return out;
}
function renderHistory() {
  if (!CAT) { $('histlist').innerHTML = '<div class="empty">Loading&hellip;</div>'; return; }
  const total = LOG.length + HEARD_LOG.length;
  if (!total) {
    $('histnote').textContent = '';
    $('histlist').innerHTML = '<div class="empty">No history yet.</div>';
    return;
  }
  const m = histMatches();
  const searching = !!$('histq').value.trim();
  $('histnote').textContent = (searching ? m.length + ' of ' + total + ' questions match'
    : total + ' questions') + ', newest first. Click to re-read.';
  const RES = { C: ['c', 'Correct'], W: ['w', 'Neg'], D: ['d', 'Dead'] };
  let h = '';
  for (const rec of m.slice(0, histShown)) {
    // heard in a room: no result of yours, just who got it
    const [cls, word] = rec.res ? (RES[rec.res] || ['', rec.res])
      : ['d', rec.by ? esc(rec.by) + ' got it' : 'Dead'];
    const depth = rec.bf != null ? ' · ' + Math.round(rec.bf * 100) + '%' : '';
    const when = rec.ts > 1e12 ? new Date(rec.ts).toLocaleDateString() : '';
    const meta = [rec.cat, rec.sub !== rec.cat ? rec.sub : null, when].filter(Boolean).join(' · ');
    h += '<div class="histrow" data-id="' + esc(rec.id) + '">'
      + '<div class="histhead"><span class="hist-ans">' + esc(rec.aDisp || rec.ans || '—') + '</span>'
      + '<span class="hist-meta">' + esc(meta) + '</span>'
      + '<span class="hist-res ' + cls + '">' + word + (rec.pow ? ' · power' : '') + depth + '</span></div>'
      + '<div class="histbody"></div></div>';
  }
  if (m.length > histShown)
    h += '<button class="btn" id="histmore">Show ' + Math.min(HIST_PAGE, m.length - histShown) + ' more</button>';
  $('histlist').innerHTML = h || '<div class="empty">Nothing matches.</div>';
  const more = $('histmore');
  if (more) more.onclick = () => { histShown += HIST_PAGE; renderHistory(); };
}
function histExpand(row) {
  const body = row.querySelector('.histbody');
  if (body.classList.contains('show')) { body.classList.remove('show'); return; }
  body.classList.add('show');
  if (body.dataset.loaded) return;
  body.dataset.loaded = '1';
  const id = row.dataset.id;
  const r = ID2ROW.get(id);
  if (r == null) {
    body.innerHTML = '<div class="statnote" style="margin:0">This question is no longer in the published catalog.</div>';
    return;
  }
  body.innerHTML = '<div class="statnote" style="margin:0">Loading&hellip;</div>';
  shardFor(CAT.tossups.set[r]).then(docs => {
    const doc = docs.get(id);
    if (!doc) { body.innerHTML = '<div class="statnote" style="margin:0">Question text unavailable.</div>'; return; }
    const slug = ID2SLUG.get(id);
    body.innerHTML = '<div class="qfull">' + esc(doc.question_sanitized || doc.question || '') + '</div>'
      + '<div class="answerline">' + answerHTML(doc.answer || doc.answer_sanitized || '') + '</div>'
      + (slug ? '<div style="margin-top:0.4rem"><a href="output/' + esc(slug) + '/stock.html">wiki page ↗</a></div>' : '');
  }).catch(() => {
    body.dataset.loaded = '';
    body.innerHTML = '<div class="statnote" style="margin:0">Could not load the question. Try again.</div>';
  });
}

/* ---------- preferences: reading settings + scope, persisted ----------
   So a refresh keeps what you just set (speed, trim, drill/focus, and the
   category/subcategory/subtype/group/difficulty scope). Sections persist as
   [unit, name] pairs, not catalog ids, so they survive a republish that
   reorders section_values. */
const PREFS = 'losReaderPrefsV1';
const FSIZE = 'losReaderFontSize';   // per-device, not part of the synced prefs
const focusLabel = v => v < 33 ? 'broad review' : v < 67 ? 'balanced' : 'targeted';
// The reading settings + scope as a plain object (sections as [unit, name]
// pairs, stable across catalog rebuilds). Saved prefs and a room's shared
// settings are both this shape.
function prefsObject() {
  const sections = [...filters.sections].map(id =>
    id === -1 ? [-1] : (CAT && CAT.section_values[id]) || null).filter(Boolean);
  return {
    wpm: settings.wpm, sent: settings.sent, scoreGiveaway: settings.scoreGiveaway,
    drill: settings.drill, focus: settings.focus,
    dist: settings.dist, distSub: settings.distSub, useDist: settings.useDist, exactDist: settings.exactDist,
    voice: settings.voice, vrate: settings.vrate, multibuzz: settings.multibuzz,
    cats: [...filters.cats], subsOff: [...filters.subsOff], altsOff: [...filters.altsOff],
    diffs: [...filters.diffs], sections,
    set: setPick.slug ? { slug: setPick.slug, from: setPick.from, to: setPick.to } : null,
    list: listPick.ids.length ? { name: listPick.name, ids: listPick.ids, exclude: listPick.exclude } : null,
  };
}
function savePrefs() {
  // In a room an edit is the room's (sent to the room server); this
  // device's saved settings stay as they were, restored on leaving.
  if (room) { roomPillsChanged(); return; }
  try {
    // up: last-write-wins stamp for cross-device sync
    localStorage.setItem(PREFS, JSON.stringify(Object.assign(prefsObject(), { up: Date.now() })));
  } catch (e) {}
}
function loadPrefs() {
  let p; try { p = JSON.parse(localStorage.getItem(PREFS) || 'null'); } catch (e) {}
  if (p) applyPrefsObject(p);
}
function applyPrefsObject(p) {
  if (typeof p.wpm === 'number') settings.wpm = p.wpm;
  if (typeof p.sent === 'number' || p.sent === 'score') settings.sent = p.sent;
  if (typeof p.scoreGiveaway === 'boolean') settings.scoreGiveaway = p.scoreGiveaway;
  if (typeof p.drill === 'boolean') settings.drill = p.drill;
  if (typeof p.focus === 'number') settings.focus = p.focus;
  if (p.dist && typeof p.dist === 'object') settings.dist = { ...DEFAULT_DIST, ...p.dist };
  if (p.distSub && typeof p.distSub === 'object') settings.distSub = p.distSub;
  if (typeof p.useDist === 'boolean') settings.useDist = p.useDist;
  if (typeof p.exactDist === 'boolean') settings.exactDist = p.exactDist;
  if (typeof p.voice === 'boolean') settings.voice = p.voice;
  if (typeof p.vrate === 'number') settings.vrate = p.vrate;
  if (typeof p.multibuzz === 'boolean') settings.multibuzz = p.multibuzz;
  const setFrom = (set, arr) => { set.clear(); for (const v of (Array.isArray(arr) ? arr : [])) set.add(v); };
  setFrom(filters.cats, p.cats); setFrom(filters.diffs, p.diffs);
  setFrom(filters.subsOff, p.subsOff); setFrom(filters.altsOff, p.altsOff);
  // settings saved before the qbreader picker: picks become switches
  if (!p.subsOff && !p.altsOff && ((p.subs || []).length || (p.subsubs || []).length)) migrateOldScope(p);
  filters.sections.clear();
  const SV = CAT.section_values || [];
  for (const pair of (p.sections || [])) {
    if (!Array.isArray(pair) || pair[0] === -1) continue;   // the retired "Unsectioned" pick
    const idx = SV.findIndex(s => s && s[0] === pair[0] && s[1] === pair[1]);
    if (idx >= 0) filters.sections.add(idx);
  }
  const sp = p.set && typeof p.set === 'object' && typeof p.set.slug === 'string' ? p.set : null;
  const okSet = sp && CAT.sets && CAT.sets.some(s => s.slug === sp.slug);
  setPick.slug = okSet ? sp.slug : null;
  setPick.from = okSet && typeof sp.from === 'number' ? sp.from : null;
  setPick.to = okSet && typeof sp.to === 'number' ? sp.to : null;
  const lp = p.list && typeof p.list === 'object' && Array.isArray(p.list.ids) ? p.list : null;
  listPick.ids = lp ? lp.ids.filter(x => typeof x === 'string' && /^[0-9a-f]{24}$/.test(x)) : [];
  listPick.name = lp && listPick.ids.length && typeof lp.name === 'string' ? lp.name : null;
  listPick.exclude = !!(lp && listPick.ids.length && lp.exclude === true);
}
// Sentences-read control: Full is "on" at sent=0, the manual last-n number
// field carries a numeric trim, and ♪ Score is the third, exclusive state
// (with its giveaway sub-toggle and hint shown only while active).
function syncSentUI() {
  const score = scoreModeOn();
  const lastN = typeof settings.sent === 'number' && settings.sent > 0;
  $('sentmode').querySelector('button').classList.toggle('on', settings.sent === 0);
  $('sentscore').classList.toggle('on', score);
  const inp = $('sentn');
  inp.value = lastN ? settings.sent : '';
  inp.classList.toggle('on', lastN);
  $('scoregrow').style.display = score ? '' : 'none';
  $('scorehint').style.display = score ? '' : 'none';
  $('scoregive').checked = settings.scoreGiveaway;
  $('senthint').style.display = score ? 'none' : '';
  syncPills();
}
// Push restored settings into the reading-panel controls (the filter chips
// re-render from state via renderFilters).
function syncControls() {
  $('wpm').value = settings.wpm;
  $('wpmval').textContent = settings.wpm;
  syncSentUI();
  $('voice').checked = settings.voice;
  $('voicerow').style.display = settings.voice ? '' : 'none';
  $('vrate').value = settings.vrate;
  $('vrateval').textContent = settings.vrate.toFixed(2) + 'x';
  $('multibuzz').checked = settings.multibuzz;
  $('multibuzzrow').style.display = settings.multibuzz ? '' : 'none';
  $('drill').checked = settings.drill;
  $('drillrow').style.display = settings.drill ? '' : 'none';
  $('focus').value = settings.focus;
  $('focusval').textContent = focusLabel(settings.focus);
  $('usedist').checked = settings.useDist;
  $('exactdist').checked = settings.exactDist;
  $('exactdist').disabled = !settings.useDist;
  renderDistEditor();
  syncPills();
}
/* ---------- distribution editor (nested weight tree) ---------- */
// Taxonomy tree for the editor, from the corpus maps: category ->
// subcategories -> subtypes (only for subtype-bearing subs). A category with
// a single subcategory collapses that level and hangs the subtypes, if any,
// directly under the category (Social Science). Alphabetical with Other/Misc
// names last, so the tree stays put as the corpus grows. Each child carries
// its split-group key in `parent` — the name whose distSub entry holds it.
let DIST_TREE = null;
function distTree() {
  if (DIST_TREE || !CAT) return DIST_TREE;
  if (!SUBTYPED_SUBS) computeSubtypedSubs();
  const subsOf = {};
  for (const s in CAT_OF_SUB) (subsOf[CAT_OF_SUB[s]] = subsOf[CAT_OF_SUB[s]] || []).push(s);
  const order = (a, b) => {
    const oa = /^(Other|Misc)\b/.test(a), ob = /^(Other|Misc)\b/.test(b);
    return oa !== ob ? (oa ? 1 : -1) : a.localeCompare(b);
  };
  const altKids = s => SUBTYPED_SUBS.has(s)
    ? [...(ALTS_OF_SUB[s] || [])].sort(order).map(a => ({ name: a, parent: s, kids: [] }))
    : [];
  DIST_TREE = Object.keys(DEFAULT_DIST).map(c => {
    const subs = (subsOf[c] || []).sort(order);
    const kids = subs.length > 1
      ? subs.map(s => ({ name: s, parent: c, kids: altKids(s) }))
      : altKids(subs[0] || '');
    return { name: c, parent: null, kids };
  });
  return DIST_TREE;
}
// Session-only expanded groups. Only category and subcategory nodes can
// expand, and those names are globally unique, so the bare name is a key.
const distOpen = new Set();
const distNodeW = n => {
  if (!n.parent) return Math.max(0, settings.dist[n.name] || 0);
  const g = settings.distSub[n.parent];
  return g && typeof g[n.name] === 'number' ? Math.max(0, g[n.name]) : 1;
};
function renderDistEditor() {
  const tree = $('disttree'); if (!tree) return;
  tree.innerHTML = '';
  tree.classList.toggle('disabled', !settings.useDist);
  const roots = distTree(); if (!roots) return;
  const den = roots.reduce((t, n) => t + distNodeW(n), 0);
  for (const n of roots) renderDistNode(tree, n, 0, den > 0 ? 100 * distNodeW(n) / den : 0, null);
  const tot = $('disttotal');
  if (tot) tot.textContent = den > 0 ? 'weights sum ' + (+den.toFixed(2)) : 'all zero';
}
function distEdited() { savePrefs(); if (!settings.drill) rebuildQueue(); renderDistEditor(); }
function renderDistNode(host, n, lv, sharePct, siblings) {
  const row = document.createElement('div');
  row.className = 'drow lv' + lv + (sharePct <= 0 ? ' zero' : '');
  const open = n.kids.length > 0 && distOpen.has(n.name);
  const tw = document.createElement('button');
  tw.type = 'button';
  tw.className = 'twist' + (n.kids.length ? (open ? ' open' : '') : ' leaf');
  tw.textContent = '▶';
  tw.setAttribute('aria-label', (open ? 'Collapse ' : 'Expand ') + n.name);
  if (n.kids.length) tw.onclick = () => {
    distOpen.has(n.name) ? distOpen.delete(n.name) : distOpen.add(n.name);
    renderDistEditor();
  };
  const nm = document.createElement('span');
  nm.className = 'dname'; nm.textContent = n.name; nm.title = n.name;
  const pct = document.createElement('span');
  pct.className = 'dpct';
  pct.textContent = sharePct > 0 ? (sharePct < 0.95 ? sharePct.toFixed(1) : Math.round(sharePct)) + '%' : '';
  const inp = document.createElement('input');
  inp.className = 'dw' + (n.parent && !settings.distSub[n.parent] ? ' untouched' : '');
  inp.type = 'number'; inp.min = '0'; inp.step = '0.5';
  inp.value = distNodeW(n);
  inp.disabled = !settings.useDist;
  inp.setAttribute('aria-label', n.name + ' weight');
  inp.onchange = () => {
    let v = parseFloat(inp.value); if (!(v >= 0)) v = 0;
    if (!n.parent) settings.dist[n.name] = v;
    else {
      // persist the whole group on first edit, so the split is explicit
      const g = settings.distSub[n.parent] = settings.distSub[n.parent] || {};
      for (const sib of siblings) if (typeof g[sib.name] !== 'number') g[sib.name] = 1;
      g[n.name] = v;
    }
    distEdited();
  };
  const bar = document.createElement('span');
  bar.className = 'bar';
  bar.style.width = Math.min(100, sharePct * (lv === 0 ? 2.2 : 4)) + '%';
  row.append(tw, nm, pct, inp, bar);
  host.appendChild(row);
  if (open) {
    const kids = document.createElement('div');
    kids.className = 'kids';
    const kden = n.kids.reduce((t, k) => t + distNodeW(k), 0);
    for (const k of n.kids)
      renderDistNode(kids, k, lv + 1, kden > 0 ? sharePct * distNodeW(k) / kden : 0, n.kids);
    const gk = n.kids[0].parent;
    if (settings.distSub[gk]) {
      const er = document.createElement('div'); er.className = 'evenrow';
      const eb = document.createElement('button');
      eb.type = 'button'; eb.className = 'linkbtn'; eb.textContent = 'Even';
      eb.setAttribute('aria-label', 'Even split for ' + gk);
      eb.onclick = () => { delete settings.distSub[gk]; distEdited(); };
      er.appendChild(eb); kids.appendChild(er);
    }
    host.appendChild(kids);
  }
}

/* ---------- controls ---------- */
function updateButtons() {
  if (room) { roomButtons(); return; }
  const main = $('mainbtn');
  if (phase === 'idle') { main.textContent = 'Start'; main.disabled = false; }
  else if (phase === 'loading') { main.textContent = 'Loading…'; main.disabled = true; }
  else if (phase === 'reading' || phase === 'paused') { main.textContent = 'Buzz'; main.disabled = false; }
  else if (phase === 'buzzed' || phase === 'selfgrade') { main.textContent = 'Buzz'; main.disabled = true; }
  else { main.textContent = 'Next question'; main.disabled = false; }
  // Big outlined Buzz while a question is live (or about to start); a
  // regular button for Next / Return once it's over.
  main.classList.toggle('big', phase !== 'done');
  main.dataset.kbd = (phase === 'done' || phase === 'idle') ? 'N'
    : (phase === 'reading' || phase === 'paused') ? 'Space' : '';
  $('pausebtn').disabled = !(phase === 'reading' || phase === 'paused');
  $('pausebtn').textContent = phase === 'paused' ? 'Resume' : 'Pause';
  $('skipbtn').disabled = !(phase === 'reading' || phase === 'paused' || phase === 'buzzed' || phase === 'selfgrade');
  const prev = $('prevbtn');
  if (prev) prev.disabled = !history.length;
  syncMobileBar();
  if (typeof syncQPane === 'function') syncQPane();   // guard: test slices stub around this
  if (typeof syncSession === 'function') syncSession();
}

function wireUp() {
  $('mainbtn').onclick = () => {
    if (room) { roomMain(); return; }
    if (phase === 'idle' || phase === 'done') loadNext();
    else if (phase === 'reading' || phase === 'paused') buzz();
  };
  $('prevbtn').onclick = toggleLastQuestion;
  $('chatinput').addEventListener('keydown', e => {
    e.stopPropagation();   // typing must not buzz/skip
    // Enter sends and closes the box, handing the keyboard back (Space buzzes
    // again); Enter on an empty box or Escape just closes it.
    if (e.key === 'Enter') { e.preventDefault(); roomChatSend(); roomChatClose(); }
    else if (e.key === 'Escape') roomChatClose();
  });
  $('chatinput').addEventListener('input', () => roomChatTyping());
  // An emptied box closes when you click away; a half-written one stays.
  $('chatinput').addEventListener('blur', () => { if (!$('chatinput').value.trim()) $('chatrow').hidden = true; });
  // The room's own row above the question (qbreader's buttons).
  $('rc-next').onclick = () => {
    if (!room) return;
    const sp = room.snap ? room.snap.phase : 'idle';
    if (sp === 'idle' || sp === 'done') roomNext(); else roomSkip();
  };
  $('rc-pause').onclick = () => { if (room) roomPause(); };
  $('rc-chat').onclick = roomChatOpen;
  $('rc-buzz').onclick = () => { if (room && phase === 'reading') roomBuzz(); };
  $('qhist').addEventListener('click', qhistClick);
  $('chatlog').addEventListener('click', qhistClick);   // a room's cards sit in its feed
  function qhistClick(e) {
    const card = e.target.closest('.qh'); if (!card) return;
    const h = qhistOf(Number(card.dataset.hid)); if (!h) return;
    if (e.target.closest('.qh-head')) { qhistToggle(h); return; }
    if (e.target.closest('.skiptoggle')) {
      h.snap.showSkipped = !h.snap.showSkipped;
      $('qh-t-' + h.hid).innerHTML = doneTextHtml(h.snap, h.buzzAt);
      return;
    }
    const cs = e.target.closest('.clue-s');
    if (cs) openCluePanel(Number(cs.dataset.si), h.snap, 'qh-t-' + h.hid);
  }
  $('pausebtn').onclick = () => {
    if (room) { roomPause(); return; }
    if (phase === 'reading') {
      // Audio pauses natively (reliable) — don't tear down the element via
      // clearTimers; just pause it. Text mode stops its reveal timer.
      if (cur.voice && audioEl) { audioEl.pause(); wordIdx = audioWordIdx(); }
      else clearTimers();
      phase = 'paused'; setStatus('reading', 'Paused');
    } else if (phase === 'paused') {
      phase = 'reading'; setStatus('reading', cur.voice ? 'Reading aloud' : 'Reading');
      if (wordIdx >= cur.units.length) startGrace();
      else if (cur.voice && audioEl) audioEl.play().catch(() => {});   // native resume
      else scheduleStep();
    }
    updateButtons();
  };
  $('skipbtn').onclick = () => { // throw the question away — nothing recorded,
    // except a multibuzz neg already made: skipping must not erase it
    if (room) { roomSkip(); return; }   // a room skip voids the question
    if (phase === 'reading' || phase === 'paused' || phase === 'buzzed' || phase === 'selfgrade') {
      if (cur && cur.negged && cur.res == null) { cur.res = 'W'; record('W'); }
      clearTimers(); loadNext();
    }
  };
  // Clicks on the text only toggle skipped clues or open a clue lookup —
  // buzzing and advancing are button-only (plus keys on desktop).
  $('qtext').addEventListener('click', e => {
    const seg = cur && e.target.closest('.segtoggle');   // score-mode hidden-run pill (also a .skiptoggle)
    if (seg) {
      const k = Number(seg.dataset.seg);
      cur.openSegs.has(k) ? cur.openSegs.delete(k) : cur.openSegs.add(k);
      renderQText(); return;
    }
    if (cur && e.target.closest('.skiptoggle')) { cur.showSkipped = !cur.showSkipped; renderQText(); return; }
    const cs = cur && phase === 'done' && e.target.closest('.clue-s');
    if (cs) openCluePanel(Number(cs.dataset.si));
    const act = e.target.closest('[data-act]');   // the set-finished card
    if (act && SET_IDX != null) {
      if (act.dataset.act === 'setstats') statsForSet(SET_IDX);
      else if (act.dataset.act === 'setpick') togglePop('set', $('pill-set'));
      e.stopPropagation();
    }
  });
  $('answerinput').addEventListener('input', () => { if (room && cur && cur.room) roomTyping(); });
  $('answerinput').addEventListener('keydown', e => {
    if (e.key === 'Enter') { e.preventDefault(); if (room && cur && cur.room) roomSubmit(); else submitAnswer(); }
    e.stopPropagation();
  });
  $('clueclose').onclick = closeCluePanel;
  $('sg-right').onclick = () => (room ? roomOverride('C') : regrade('C'));
  $('sg-wrong').onclick = () => (room ? roomOverride('W') : regrade('W'));

  document.addEventListener('keydown', e => {
    if (e.target.tagName === 'INPUT') return;
    if (e.key === 'k' || e.key === 'K') { e.preventDefault(); toggleLastQuestion(); return; }
    if (e.key === 'Enter' && room) { e.preventDefault(); roomChatOpen(); return; }   // Enter opens the room chat
    if (e.code === 'Space') { e.preventDefault();
      if (room) roomMain();
      else if (phase === 'reading' || phase === 'paused') buzz();
      else if (phase === 'done' || phase === 'idle') loadNext();
    }
    else if (e.key === 'n' || e.key === 'N') { if (phase === 'done' || phase === 'idle') loadNext(); }
    else if (e.key === 's' || e.key === 'S') { $('skipbtn').click(); }
    else if (e.key === 'p' || e.key === 'P') { $('pausebtn').click(); }
  });

  $('wpm').value = settings.wpm;
  $('wpmval').textContent = settings.wpm;
  $('wpm').oninput = e => {
    settings.wpm = Number(e.target.value);
    $('wpmval').textContent = settings.wpm;
    savePrefs();
    syncPills();
  };
  // Question text size in px. Per-device (like the clue-search backend): a
  // size that reads well on a phone is wrong on a monitor, so it never
  // syncs. Defaults to the stylesheet's computed size for this layout.
  const applyFsize = px => {
    document.documentElement.style.setProperty('--qsize', px + 'px');
    $('fsize').value = px;
    $('fsizeval').textContent = px + 'px';
    syncPills();
  };
  let fsize = Number(localStorage.getItem(FSIZE));
  if (!(fsize >= 13 && fsize <= 28))
    fsize = Math.round(parseFloat(getComputedStyle($('qtext')).fontSize)) || 17;
  applyFsize(fsize);
  $('fsize').oninput = e => {
    fsize = Number(e.target.value);
    applyFsize(fsize);
    try { localStorage.setItem(FSIZE, String(fsize)); } catch (err) {}
  };
  // Entering or leaving score mode changes the corpus restriction (notation
  // questions only), so those transitions rebuild the scope + queue.
  const setSent = v => {
    const wasScore = scoreModeOn();
    settings.sent = v;
    if (wasScore !== scoreModeOn()) onFilter();
    savePrefs();
  };
  $('sentmode').querySelector('button').onclick = () => {
    setSent(0);
    syncSentUI();
  };
  $('sentscore').onclick = () => {
    setSent('score');
    syncSentUI();
  };
  $('scoregive').onchange = e => {
    settings.scoreGiveaway = e.target.checked;
    savePrefs();
  };
  $('sentn').oninput = e => {
    const v = Math.floor(Number(e.target.value));
    setSent(Number.isFinite(v) && v > 0 ? Math.min(v, 99) : 0);
    // Don't rewrite the field mid-typing; just reflect the active state.
    $('sentmode').querySelector('button').classList.toggle('on', settings.sent === 0);
    $('sentscore').classList.remove('on');
    $('scoregrow').style.display = 'none';
    $('scorehint').style.display = 'none';
    $('sentn').classList.toggle('on', settings.sent > 0);
    $('senthint').style.display = '';
    syncPills();
  };
  $('sentn').onblur = syncSentUI;
  // Voice reading — plays pre-generated audio; restricts the queue to
  // questions that have audio. Toggling loads the manifest, then rebuilds.
  if (!voiceAvailable()) {
    $('voicetoggle').style.display = 'none';
    $('voicerow').style.display = 'none';
  } else {
    $('voice').onchange = e => {
      settings.voice = e.target.checked;
      $('voicerow').style.display = settings.voice ? '' : 'none';
      savePrefs();
      if (settings.voice) enterAudioMode(); else { onFilter(); }
    };
    $('vrate').oninput = e => {
      settings.vrate = Number(e.target.value);
      $('vrateval').textContent = settings.vrate.toFixed(2) + 'x';
      if (audioEl) audioEl.playbackRate = voiceRate();   // live, mid-question
      savePrefs();
    };
  }
  // Multibuzz — a wrong answer resumes reading instead of ending the
  // question. Takes effect at the next wrong answer; no queue impact.
  $('multibuzz').onchange = e => {
    settings.multibuzz = e.target.checked;
    $('multibuzzrow').style.display = settings.multibuzz ? '' : 'none';
    savePrefs();
  };
  // Drill mode + focus slider. settings.focus holds the raw 0..100 value;
  // rebuildQueue derives the drive blend and sampling temperature from it
  // (0 -> broad/schedule-driven, 100 -> targeted/hammer-weaknesses).
  $('drill').onchange = e => {
    settings.drill = e.target.checked;
    $('drillrow').style.display = settings.drill ? '' : 'none';
    rebuildQueue();
    savePrefs();
  };
  $('focus').oninput = e => {
    settings.focus = Number(e.target.value);
    $('focusval').textContent = focusLabel(settings.focus);
    if (settings.drill) rebuildQueue();
    savePrefs();
  };
  const railPick = e => {
    const row = e.target.closest('.srow[data-i]');
    if (row) openSessionRow(sessionList[Number(row.dataset.i)]);
  };
  $('rail-list').onclick = railPick;
  $('rail-list').onkeydown = e => { if (e.key === 'Enter') railPick(e); };
  $('usedist').onchange = e => {
    settings.useDist = e.target.checked;
    $('exactdist').disabled = !settings.useDist;
    renderDistEditor();
    savePrefs();
    if (!settings.drill) rebuildQueue();
  };
  $('exactdist').onchange = e => {
    settings.exactDist = e.target.checked;
    savePrefs();
    if (!settings.drill) rebuildQueue();
  };
  $('distreset').onclick = () => {
    settings.dist = { ...DEFAULT_DIST };
    settings.distSub = {};
    renderDistEditor();
    savePrefs();
    if (!settings.drill) rebuildQueue();
  };
  // Category picker (modal) and set picker (popover).
  $('pill-scope').onclick = e => { e.stopPropagation(); openCatModal($('catmodal').hidden); };
  $('catmodal').addEventListener('click', onCatModalClick);
  document.addEventListener('keydown', e => { if (e.key === 'Escape' && !$('catmodal').hidden) openCatModal(false); });
  $('setq').addEventListener('input', renderSetList);
  $('setlist').addEventListener('click', e => {
    const b = e.target.closest('.setrow'); if (!b) return;
    const i = Number(b.dataset.i);
    pickSet(i === SET_IDX ? null : i);
  });
  $('setany').onclick = () => pickSet(null);
  $('listplay').onclick = () => pickList($('listin').value);
  $('listclear').onclick = () => { $('listin').value = ''; pickList(null); };
  const range = which => setRange(Number($('pfrom').value), Number($('pto').value), which);
  $('pfrom').onchange = () => { range('from'); renderSetPop(); };
  $('pto').onchange = () => { range('to'); renderSetPop(); };
  $('setstats').onclick = () => { if (SET_IDX != null) statsForSet(SET_IDX); };
  $('tab-play').onclick = () => showView('play');
  $('tab-stats').onclick = () => showView('stats');
  $('tab-missed').onclick = () => showView('missed');
  $('tab-history').onclick = () => showView('history');
  $('rail-stats').onclick = () => showView('stats');
  $('missedlist').addEventListener('click', e => {
    const t = e.target.closest('.simtoggle');
    if (!t) return;
    const open = t.nextElementSibling.classList.toggle('open');
    t.textContent = (open ? '▾' : '▸') + t.textContent.slice(1);
  });
  // Clue-search backend toggle (cloud / in-browser). Per-device — the
  // model download is a per-device commitment, so it never syncs.
  $('csmode').addEventListener('click', e => {
    const b = e.target.closest('button');
    if (!b) return;
    losClueSearch.setMode(b.dataset.m);
    syncCsUI();
    if (b.dataset.m === 'local') losClueSearch.prepare().catch(() => {});
  });
  losClueSearch.onProgress(p => {
    const el = $('csprog');
    if (!el) return;
    if (p.phase === 'model') {
      el.style.display = '';
      el.textContent = 'Downloading model · ' + p.loadedMB + ' / ' + p.totalMB + ' MB';
    } else if (p.phase === 'ready') {
      el.style.display = '';
      el.textContent = 'Model ready.';
    }
  });
  syncCsUI();
  $('histq').addEventListener('input', () => { histShown = HIST_PAGE; renderHistory(); });
  $('histq').addEventListener('keydown', e => e.stopPropagation());   // typing must not buzz/skip
  $('histlist').addEventListener('click', e => {
    if (e.target.closest('a')) return;
    const row = e.target.closest('.histrow');
    if (row) histExpand(row);
  });
  initMobile();
}

function showView(v) {
  for (const name of ['play', 'stats', 'missed', 'history']) {
    $('view-' + name).style.display = name === v ? '' : 'none';
    $('tab-' + name).classList.toggle('on', name === v);
  }
  $('wrap').dataset.view = v;   // page width + pills row follow the view
  $('topbar').classList.remove('menu-open');
  $('open-menu').setAttribute('aria-expanded', 'false');
  if (v !== 'play') closeCluePanel();
  syncSession();
  if (v === 'stats') renderStats();
  if (v === 'missed') renderMissed();
  if (v === 'history') renderHistory();
  syncQPane();   // leaving the play view mid-question must retract the run-out
}

/* ---------- page chrome: setting pills, popovers, session column ----------
 * The setting pills above the question each open a popover holding the
 * reader's existing control panels (the same DOM nodes, ids and handlers
 * as ever — only their container changed). A popover is a .los-sheet from
 * lib/js/mobile.js: a bottom sheet in mobile layout, an anchored dropdown
 * under its pill on desktop (placePop). Pill labels mirror the settings
 * (syncPills); the session tally and the optional session column are a
 * read-only view of sessionRows (syncSession). */

const POPS = {};          // name -> losSheet api
let popAnchor = null;     // the pill/button that opened the current popover

// Labels for the four reading-setting pills.
function pillLabels() {
  const cats = [...filters.cats], picks = filters.subsOff.size + filters.altsOff.size + filters.sections.size;
  const ds = [...filters.diffs].sort((a, b) => a - b);
  const set = SET_IDX != null && CAT ? CAT.sets[SET_IDX] : null;
  const list = LIST_ROWS ? (listPick.exclude ? 'Except ' : '') + (listPick.name || LIST_ROWS.size + ' questions') : null;
  return {
    list: list || 'Any list',
    scope: !cats.length ? 'All categories'
      : cats[0] + (cats.length > 1 ? ' +' + (cats.length - 1) : '') + (picks ? ' (' + picks + ')' : ''),
    set: set ? set.name : 'Any set',
    // a set has its own difficulty; the filter doesn't apply
    diff: set ? 'Difficulty ' + set.difficulty : !ds.length ? 'All difficulties'
      : ds.length > 3 ? ds.length + ' difficulties' : 'Difficulty ' + ds.join(', '),
    speed: settings.wpm + ' wpm',
    sent: scoreModeOn() ? '♪ Score clues' : settings.sent > 0
      ? 'Last ' + settings.sent + ' sentence' + (settings.sent > 1 ? 's' : '') : 'Full question',
  };
}
function syncPills() {
  const el = id => document.getElementById(id);
  if (!el('pl-scope')) return;
  const L = pillLabels();
  el('pl-scope').textContent = L.scope;
  el('pl-diff').textContent = L.diff;
  el('pl-speed').textContent = L.speed;
  el('pl-sent').textContent = L.sent;
  el('pl-text').textContent = 'Text ' + (el('fsize').value || 17) + 'px';
  if (el('pl-set')) {
    el('pl-set').textContent = L.set;
    el('pill-set').classList.toggle('set', SET_IDX != null);
    el('pill-diff').disabled = SET_IDX != null;
    el('pill-diff').classList.toggle('dim', SET_IDX != null);
  }
  if (el('pl-list')) {
    el('pl-list').textContent = L.list;
    el('pill-list').classList.toggle('set', !!LIST_ROWS);
  }
  if (room) roomPillsChanged();
}
// Older name kept: renderFilters calls it after every scope change.
function updateScopeBadge() { syncPills(); }

// The session column needs a page wide enough to sit beside a full-width
// question column (build_reader.py centers the pills to match).
const RAIL_MQ = '(min-width: 1200px)';
// "4/6 correct this session" + the session column, from sessionRows.
let sessionList = sessionRows;   // what the session column shows (rows + heard)
// This session's statline: powers / 10s / negs / 0s, points and celerity
// (mean 1 - buzz depth over correct buzzes). A 0 is a wrong buzz after the
// question had finished (no penalty); questions you didn't buzz on — dead,
// or someone else's in a room — aren't anything.
function sessionStats() {
  const st = { pts: 0, p: 0, t: 0, n: 0, z: 0, cel: 0, celN: 0 };
  for (const r of sessionRows) {
    if (r.res === 'C') {
      if (r.pow) st.p++; else st.t++;
      if (r.bf != null) { st.cel += 1 - r.bf; st.celN++; }
    } else if (r.res === 'W') {
      if (r.bf != null && r.bf < 1) st.n++; else st.z++;
    }
  }
  st.pts = 15 * st.p + 10 * st.t - 5 * st.n;
  return st;
}
// The score table at the top of the right column: every player in a room
// (the room's own tally, best first), or just you solo.
function renderScoreboard() {
  const el = $('scorebox'); if (!el) return;
  let rows;
  if (room) {
    const s = room.snap && room.snap.kind === 'reader' ? room.snap : null;
    const sc = (s && s.scores) || {};
    const names = new Set([...room.roster.keys(), ...Object.keys(sc)]);
    const buzzer = s && s.phase === 'buzzed' ? s.buzzer : null;
    const locked = new Set(s ? s.locked : []);
    rows = [...names].map(n => {
      const r = sc[n] || {};
      return { name: n, me: n === room.name, off: !room.roster.has(n), buzz: n === buzzer, out: locked.has(n),
        pts: r.pts || 0, p: r.p || 0, t: r.g || 0, n: r.n || 0, z: r.z || 0 };
    }).sort((a, b) => b.pts - a.pts || a.name.localeCompare(b.name));
  } else {
    const st = sessionStats();
    rows = [{ name: 'You', me: true, pts: st.pts, p: st.p, t: st.t, n: st.n, z: st.z, cel: st.celN ? st.cel / st.celN : null }];
  }
  el.innerHTML = '<table class="sbt"><thead><tr><th class="nm">' + (room ? 'Players' : 'Score') + '</th>'
    + '<th title="Powers (15)">P</th><th title="Tens (10)">10</th><th title="Negs (−5)">N</th>'
    + '<th title="Wrong after the question finished (0)">0</th><th class="pts">Pts</th></tr></thead><tbody>'
    + rows.map(r => '<tr class="' + (r.me ? 'me' : '') + (r.off ? ' off' : '') + (r.buzz ? ' buzz' : '') + (r.out ? ' out' : '')
      + '"' + (r.buzz ? ' title="Buzzed"' : r.out ? ' title="Locked out this question"' : '') + '>'
      + '<td class="nm">' + esc(r.name) + '</td>'
      + '<td' + (r.p ? ' class="pw"' : '') + '>' + r.p + '</td><td>' + r.t + '</td>'
      + '<td' + (r.n ? ' class="ng"' : '') + '>' + r.n + '</td><td>' + r.z + '</td>'
      + '<td class="pts">' + r.pts + '</td></tr>').join('')
    + '</tbody></table>'
    + (!room && rows[0].cel != null ? '<div class="sbcel">Celerity ' + rows[0].cel.toFixed(3) + '</div>' : '');
}
function syncSession() {
  const line = $('sessline'); if (!line) return;
  const n = sessionRows.length;
  const st = sessionStats();
  const any = st.p + st.t + st.n + st.z;
  line.innerHTML = any ? '<b>' + st.pts + '</b> pts · ' + st.p + '/' + st.t + '/' + st.n + '/' + st.z : '';
  line.title = 'Points and powers/10s/negs/0s this session';
  renderScoreboard();
  const rail = $('sessrail');
  const show = losLayout() !== 'mobile' && window.matchMedia(RAIL_MQ).matches
    && $('wrap').dataset.view === 'play' && !$('cluepanel').classList.contains('show');
  rail.hidden = !show;
  if (!show) return;
  // Heard room questions list alongside your own, but only your answers
  // count toward the score.
  sessionList = sessionHeard.length
    ? sessionRows.concat(sessionHeard).sort((a, b) => (a.ts || 0) - (b.ts || 0)) : sessionRows;
  if (!sessionList.length) {
    $('rail-list').innerHTML = '<div class="railempty">Your answers this session show up here.</div>';
    return;
  }
  void n;
  const first = Math.max(0, sessionList.length - 12);
  $('rail-list').innerHTML = sessionList.slice(first).map((r, i) => [r, first + i]).reverse().map(([r, i]) => {
    const heard = !r.res, ok = r.res === 'C';
    const word = heard ? (r.by ? r.by + ' got it' : 'dead, no buzz from you')
      : ok ? (r.pow ? 'power' : 'correct') : r.res === 'W' ? 'neg' : 'dead';
    const can = sessionRowReachable(r);
    return '<div class="srow' + (can ? ' can' : '') + (heard ? ' heard' : '') + (cur && cur.rec === r ? ' on' : '') + '" title="' + esc(word) + '"'
      + (can ? ' data-i="' + i + '" role="button" tabindex="0"' : '') + '><span class="a">' + esc(r.aDisp || r.ans || '—') + '</span>'
      + '<span class="at">' + (r.bf != null ? Math.round(r.bf * 100) + '%' : '—') + '</span>'
      + '<span class="m' + (heard ? ' h' : ok ? '' : ' x') + '">' + (heard ? '·' : ok ? '✓' : '✗') + '</span></div>';
  }).join('');
}

// Desktop: drop the popover under its anchor, clamped to the viewport.
// Mobile: clear the inline position so the sheet CSS takes over.
function placePop(name) {
  const el = $('pop-' + name);
  if (losLayout() === 'mobile' || !popAnchor) { el.style.left = el.style.top = ''; return; }
  const r = popAnchor.getBoundingClientRect();
  const w = el.offsetWidth || 340;
  const vw = document.documentElement.clientWidth;
  const left = Math.max(12, Math.min(r.left, vw - w - 12));
  el.style.left = (left + window.scrollX) + 'px';
  el.style.top = (r.bottom + window.scrollY + 6) + 'px';
}
function togglePop(name, anchor) {
  const p = POPS[name]; if (!p) return;
  if (p.isOpen()) { p.close(); return; }
  popAnchor = anchor;
  if (name === 'set') renderSetPop();
  if (name === 'list') renderListPop();
  p.open();          // displayed first, so placePop can measure it
  placePop(name);
}
function initPops() {
  for (const el of document.querySelectorAll('.pop')) {
    const name = el.id.slice(4);
    const mark = on => {
      for (const b of document.querySelectorAll('[data-pop="' + name + '"]')) {
        b.classList.toggle('open', on);
        b.setAttribute('aria-expanded', on ? 'true' : 'false');
      }
    };
    POPS[name] = losSheet(el, { onOpen: () => mark(true), onClose: () => mark(false) });
  }
  for (const b of document.querySelectorAll('[data-pop]')) {
    b.addEventListener('click', e => {
      e.stopPropagation();
      $('topbar').classList.remove('menu-open');
      togglePop(b.dataset.pop, b);
    });
  }
  // Desktop dropdowns close on an outside click (the sheet backdrop is
  // hidden on desktop). composedPath, not contains: a chip click re-renders
  // its row, so the target may already be detached by the time we see it.
  document.addEventListener('click', e => {
    if (losLayout() === 'mobile') return;
    const path = e.composedPath();
    for (const n in POPS) if (POPS[n].isOpen() && !path.includes(POPS[n].el)) POPS[n].close();
  });
  window.addEventListener('resize', () => { for (const n in POPS) if (POPS[n].isOpen()) placePop(n); });
}

// Mirror label + disabled state from the desktop controls onto the bottom
// bar. Called from updateButtons(), so the bar can never drift.
function syncMobileBar() {
  const m = $('m-main'); if (!m) return;
  m.textContent = $('mainbtn').textContent;
  m.disabled = $('mainbtn').disabled;
  $('m-pause').textContent = $('pausebtn').textContent;
  $('m-pause').disabled = $('pausebtn').disabled;
  $('m-skip').disabled = $('skipbtn').disabled;
  $('m-prev').disabled = $('prevbtn').disabled;
}

/* Live-question run-out: while a question is live on a phone, #qspacer
 * extends the page so the revealing text can be scrolled to sit anywhere on
 * screen — plain manual scrolling, no auto-follow. The spacer holds through
 * buzz/grading so the page doesn't jump under the answer input. A new
 * question resets the view to the top. Voice mode is exempt — its text is
 * hidden until done anyway. */
let qpaneQid = null;

function qpaneLive() {
  return !!(window.losLayout && losLayout() === 'mobile' && cur && !cur.voice
    && (phase === 'reading' || phase === 'paused' || phase === 'buzzed' || phase === 'selfgrade')
    && $('view-play').style.display !== 'none');
}

// Called on phase changes and layout flips (via updateButtons).
function syncQPane() {
  const sp = $('qspacer'); if (!sp) return;
  const live = qpaneLive();
  sp.hidden = !live;
  if (live && qpaneQid !== cur.q.id) {
    qpaneQid = cur.q.id;
    window.scrollTo({ top: 0 });
  }
}

// The control panels live in their popovers in both modes now; only the
// grace timerbar moves — into the phone's bottom bar, and back onto the
// progress line under the question meta on desktop.
function placePanels(mode) {
  const timerbar = document.querySelector('.timerbar');
  if (mode === 'mobile') $('mbar-timer').appendChild(timerbar);
  else document.querySelector('.progline').appendChild(timerbar);
  for (const n in POPS) if (POPS[n].isOpen()) placePop(n);
}

// While the answer input is focused on mobile, ride the bottom bar above
// the on-screen keyboard (visualViewport gives the visible height) and
// center the input. Listeners detach on blur so no stale offsets stick.
function initKbInset() {
  const vv = window.visualViewport; if (!vv) return;
  const input = $('answerinput'), mbar = $('mbar');
  let active = false;
  const onVV = () => {
    if (!active) return;
    mbar.style.bottom = Math.max(0, window.innerHeight - vv.height - vv.offsetTop) + 'px';
  };
  input.addEventListener('focus', () => {
    if (losLayout() !== 'mobile') return;
    active = true;
    vv.addEventListener('resize', onVV);
    vv.addEventListener('scroll', onVV);
    setTimeout(() => {
      onVV();
      input.scrollIntoView({ block: 'center', behavior: 'smooth' });
    }, 300);
  });
  input.addEventListener('blur', () => {
    active = false;
    mbar.style.bottom = '';
    vv.removeEventListener('resize', onVV);
    vv.removeEventListener('scroll', onVV);
  });
}

// Top-bar Sync entry: shown once sync.js has enabled its panel (it loads
// after this file), labelled by the sign-in state.
function syncSignInButton() {
  const b = $('open-sync'), panel = $('syncpanel');
  if (!b || !panel) return;
  const on = panel.style.display !== 'none';
  b.style.display = on ? '' : 'none';
  const signed = !!(window.losReaderHook.searchAuth && window.losReaderHook.searchAuth());
  b.textContent = signed ? 'Account' : 'Sign in';
}

function initMobile() {
  if (!window.losSheet || !$('mbar')) return;  // mobile.js not loaded
  initPops();

  // Phone: the view tabs fold into a Menu dropdown.
  $('open-menu').onclick = e => {
    e.stopPropagation();
    const open = $('topbar').classList.toggle('menu-open');
    $('open-menu').setAttribute('aria-expanded', open ? 'true' : 'false');
  };
  document.addEventListener('click', e => {
    if (!e.target.closest('#viewtabs')) {
      $('topbar').classList.remove('menu-open');
      $('open-menu').setAttribute('aria-expanded', 'false');
    }
  });


  // Bottom-bar proxies — route through the real buttons.
  $('m-main').onclick = () => $('mainbtn').click();
  $('m-pause').onclick = () => $('pausebtn').click();
  $('m-skip').onclick = () => $('skipbtn').click();
  $('m-prev').onclick = () => $('prevbtn').click();
  $('m-chat').onclick = roomChatOpen;

  // Swipes on the question card. Left = advance (Next when finished, Skip
  // — uncounted — while live, step forward in review); right = previous.
  // Buzzing stays button-only: a timing-critical action must not wait on
  // gesture disambiguation.
  losSwipe($('qcard'), {
    left: () => {
      if (phase === 'done' || phase === 'idle') loadNext();
      else if (phase === 'reading' || phase === 'paused' || phase === 'buzzed' || phase === 'selfgrade') $('skipbtn').click();
    },
    right: toggleLastQuestion,
  });

  window.addEventListener('loslayout', e => { placePanels(e.detail); syncQPane(); syncSession(); });
  const railMq = window.matchMedia(RAIL_MQ);
  if (railMq.addEventListener) railMq.addEventListener('change', syncSession);
  placePanels(losLayout());
  initKbInset();
  syncPills();
  syncSession();
  // sync.js runs after this file; read its panel state once it has.
  const afterScripts = () => { syncSignInButton(); setTimeout(syncSignInButton, 1500); };
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', afterScripts);
  else afterScripts();
  $('open-sync').addEventListener('click', syncSignInButton);
  // Charts read the theme at draw time; repaint them if it flips.
  if (window.matchMedia) {
    const mq = window.matchMedia('(prefers-color-scheme: dark)');
    const onTheme = () => { if ($('view-stats').style.display !== 'none') renderStats(); };
    if (mq.addEventListener) mq.addEventListener('change', onTheme);
  }
}

/* ---------- multiplayer rooms ----------
   "Play with friends": a room is a name in the URL (reader.html?room=
   study-hall); opening it joins the room, or starts it if nobody's there.
   The game runs on the room server (rooms/worker.mjs: one Durable Object
   per room name): the reading clock, buzz arbitration, the answer checker,
   scores and the room feed. Nobody hosts; players come and go.

   Every client renders the server's state (roomApply -> roomShow) and
   reveals the text on the synced server clock (reader_room.js). What only
   a reader can do stays here: picking questions (whoever presses Next
   sends a few picks from their queue, which follows the room's shared
   settings — roomPicks), loading the text, and telling the server what it
   needs about a question (unit count, power mark, answerline —
   roomMetaOf) — for the next question as soon as it's prefetched, so
   Next starts reading at once. Each client also nudges the server when a
   deadline passes on its clock ({t:'tick'}, roomArmTick); the server acts
   on its own clock.

   Layout (qbreader's): one feed under the question, newest on top — chat,
   game events, buzz lines with the answer typed live, and each finished
   question as a collapsed card (roomFeed). A countdown sits above the
   players table while someone answers or the buzz window runs.

   Stats: each player's own buzz becomes a normal LOG row (flagged
   room: true) when the question ends; a question nobody got counts as
   dead for players who saw it from the start and never buzzed. Questions
   someone else answered before you buzzed aren't recorded for you, and a
   skip voids the question for everyone. */
const RR = globalThis.qbReaderRoom;
const ROOM_NAME = 'losReaderRoomName';   // per-device display name
const ROOM_GRACE_MS = 5000;     // buzz window after the reading ends (the server's GRACE_MS)
const ROOM_LOAD_CAP_MS = 1200;  // a loading question starts by then (the server's LOAD_CAP_MS)
const ROOM_FREEZE_MS = 3000;    // a buzz the server never answered stops holding the reveal

const fmtPts = p => (p > 0 ? '+' + p : p < 0 ? '−' + Math.abs(p) : '0');
function roomPowerIdx() { return cur ? cur.units.findIndex(u => u.t === '(*)') : -1; }

/* --- entering / leaving --- */
function roomEnter(opts) {
  if (room) roomLeave(true);
  clearTimers();   // a solo question in progress is abandoned (not recorded)
  let cid = null;
  try { cid = sessionStorage.getItem('losReaderRoomCid'); } catch (e) {}
  if (!cid) {
    cid = Math.random().toString(36).slice(2, 12);
    try { sessionStorage.setItem('losReaderRoomCid', cid); } catch (e) {}
  }
  room = {
    room: opts.room, server: opts.server || RR.DEFAULT_SERVER, name: opts.name, cid,
    clock: RR.makeClock(), roster: new Map(), welcomed: false,
    snap: null, loadingQn: null, recorded: new Set(), frozen: null, myBuzz: null,
    answered: null, stash: null, audioT0: null, frame: null, sock: null,
    ownPrefs: prefsObject(), feedEls: new Map(), preSent: null, timerTxt: null,
    chatLive: new Map(), chatSent: '',
  };
  room.sock = RR.connect({ room: room.room, server: room.server, name: room.name, cid, clock: room.clock,
    onMessage: roomMsg, onOpen: () => renderRoomBar(), onClose: () => renderRoomBar() });
  try { localStorage.setItem(ROOM_NAME, room.name); } catch (e) {}
  try { window.history.replaceState(null, '', RR.joinUrl(room.room, room.server)); } catch (e) {}
  document.body.dataset.room = 'on';
  room.frame = setInterval(roomFrame, 50);
  $('chatpanel').hidden = false; $('chatlog').innerHTML = '';
  $('qhist').hidden = true; $('liveans').hidden = true;
  $('chatrow').after($('answerrow'));   // qbreader's place: under the buttons, above the question
  cur = null; phase = 'idle';
  $('answerrow').classList.remove('show');
  $('judge').classList.remove('show');
  $('wikibox').classList.remove('show');
  $('selfgrade').style.display = 'none';
  $('m-set').textContent = ''; $('m-src').textContent = ''; $('m-cat').textContent = ''; $('m-diff').textContent = '';
  $('qtext').innerHTML = '<div class="empty">Joining <b>' + esc(room.room) + '</b>&hellip;</div>';
  setStatus('', '');
  renderRoomPanel(); renderRoomBar(); updateButtons();
}

// silent: switching rooms (no notice)
function roomLeave(silent, notice) {
  if (!room) return;
  const r = room;
  r.sock.close();
  clearInterval(r.frame);
  for (const t of ['stepT', 'flushT', 'typingT', 'frozenT', 'tickT', 'cfgTimer', 'cfgLater', 'chatTypT']) clearTimeout(r[t]);
  room = null;
  clearTimers();
  document.body.dataset.room = '';
  $('chatpanel').hidden = true; $('chatlog').innerHTML = ''; $('liveans').hidden = true; $('qhist').hidden = false;
  $('chatrow').hidden = true; $('chatinput').value = '';
  $('taplookup').after($('answerrow'));   // back under the question
  if (CAT) {   // back to this device's own settings
    applyPrefsObject(r.ownPrefs);
    syncControls();
    if (settings.voice && !AUDIO_HAVE) enterAudioMode(); else { renderFilters(); rebuildQueue(); }
  }
  $('sg-right').textContent = 'I was right'; $('sg-wrong').textContent = 'I was wrong';
  try {
    const u = new URL(location.href);
    u.searchParams.delete('room'); u.searchParams.delete('server');
    window.history.replaceState(null, '', u.toString());
  } catch (e) {}
  if (silent) return;
  cur = null; phase = 'idle';
  $('m-set').textContent = ''; $('m-src').textContent = ''; $('m-cat').textContent = ''; $('m-diff').textContent = '';
  $('answerrow').classList.remove('show');
  $('judge').classList.remove('show');
  $('wikibox').classList.remove('show');
  $('selfgrade').style.display = 'none';
  $('timerfill').style.width = '0%';
  setProgress(0); setStatus('', '');
  $('qtext').innerHTML = '<div class="empty">' + (notice ? esc(notice) + ' ' : '')
    + (CAT ? queueSize().toLocaleString() + ' questions in scope. Press <b>Start</b> to keep practicing solo.' : '') + '</div>';
  renderRoomPanel(); renderRoomBar(); updateButtons();
}

function roomSend(m) { if (room && room.sock) room.sock.send(m); }

/* --- socket messages --- */
function roomMsg(m) {
  if (!room) return;
  if (m.t === 'welcome') {
    room.welcomed = true;
    room.name = m.name;   // the server's pick: "Ann 2" when an Ann is already here
    room.snap = null;     // a reconnect's state replaces whatever we had
    roomApply(m.state);
    // A brand-new room starts with this player's settings.
    if (!m.state.cfg) roomSend({ t: 'cfg', cfg: roomCfg() });
    renderRoomPanel();
  } else if (m.t === 'state') {
    roomApply(m.state);
  } else if (m.t === 'chat_typing') {
    if (m.name !== room.name) roomChatLive(m.name, String(m.text || ''));
  } else if (m.t === 'typing') {
    if (m.name === room.name) return;
    room.typing = { name: m.name, text: String(m.text || '') };
    roomLiveRender();
  } else if (m.t === 'buzz_pending') {
    const s = room.snap;
    if (!s || s.phase !== 'reading' || s.locked.includes(m.name)) return;
    roomFreeze(m.name, s);
    if (m.name !== room.name) setStatus('buzzed', m.name + ' buzzed');
    updateButtons();
  } else if (m.t === 'rejected') {
    if (!room.myBuzz) return;
    room.myBuzz = null; room.stash = null;
    $('answerrow').classList.remove('show');
    // Lost a window someone else opened: their buzz state is on its way.
    // Otherwise the buzzers were shut: pick the state back up.
    if (!room.frozen || room.frozen === room.name) { room.frozen = null; if (room.snap) roomShow(room.snap); }
    updateButtons();
  } else if (m.t === 'full') {
    roomLeave(false, esc(room.room) + ' is full.');
  }
}

/* --- applying the server's state --- */
function roomApply(s) {
  if (!room || !s || s.v !== 1) return;
  const prev = room.snap;
  if (prev && s.epoch === prev.epoch && s.seq <= prev.seq) return;   // stale
  room.snap = s;
  room.roster = new Map((s.players || []).map(n => [n, 1]));
  for (const n of [...room.chatLive.keys()]) if (!room.roster.has(n)) roomChatLive(n, '');   // left mid-message
  // A skip goes straight to the next question, so this reader never sees the
  // skipped one finish: record it from its card (a neg made before the skip
  // stands).
  if (prev && prev.q && s.qn !== prev.qn && cur && cur.room && cur.roomQn === prev.qn) {
    const card = (s.feed || []).find(x => x.k === 'card' && x.qn === prev.qn);
    if (card) roomRecord({ epoch: prev.epoch, qn: prev.qn, voided: !!card.voided, buzzes: card.buzzes || [] }, cur);
  }
  roomCfgView(s);
  if (CAT) roomRoute(s);
  roomAskUp(s);
  roomFeed(s);
  roomArmTick(s);
  renderRoomBar(); updateButtons();
}
function roomRoute(s) {
  if (!s.q) {
    renderRoomBar(); updateButtons();
    if (s.ended) $('qtext').innerHTML = '<div class="empty">No questions left in this scope.</div>';
    else if (!cur) $('qtext').innerHTML = '<div class="empty"><b>' + esc(room.room) + '</b>. Press <b>Start</b> when everyone&rsquo;s here.</div>';
    return;
  }
  roomPrefetch(s.next, s);
  if (!cur || !cur.room || cur.roomQn !== s.qn) { roomLoad(s); return; }
  if (s.phase === 'done') roomRecord(s, cur);
  roomShow(s);
}

// The next question: load it now, and tell the server it's here (with what
// the server needs to know about it), so Next starts reading at once.
function roomPrefetch(next, s) {
  if (!next) room.preSent = null;   // dropped (scope change): a re-announcement is reported again
  if (!next || !CAT) return;
  const r = ID2ROW.get(next.id);
  if (r == null) return;
  const id = next.id, sent = s.cfg && typeof s.cfg.sent === 'number' ? s.cfg.sent : 0;
  shardFor(CAT.tossups.set[r]).then(docs => {
    const doc = docs.get(id), key = id + ':' + sent;
    if (!room || !doc || room.preSent === key) return;
    room.preSent = key;
    roomSend({ t: 'pre', id, sent, meta: roomMetaOf(questionSnap(r, doc, { room: true, sent, voice: false })) });
  }).catch(() => {});
  if (s.cfg && s.cfg.voice) prefetchAudio(id);
}
// The scope changed and the announced next question went with it: propose
// one from this reader's queue (now built under the new scope), so the next
// Next still starts at once. Everyone may; the server takes the first.
function roomAskUp(s) {
  if (!CAT || !s.q || s.next || s.ended || room.upFor === s.qn + ':' + room.cfgKey) return;
  room.upFor = s.qn + ':' + room.cfgKey;
  roomSend({ t: 'up', picks: roomPicks(true) });
}
// What the server needs about a question: how many units it reads (and
// which go slow), where the power mark is, and the answerline to judge.
function roomMetaOf(c) {
  return { n: c.units.length, slow: [...c.slow], pw: c.units.findIndex(u => u.t === '(*)'),
    a: c.q.a || c.q.as || '', ans: answerMain(c.q.a || c.q.as || '') };
}

function roomLoad(s) {
  if (room.loadingQn === s.qn) return;
  room.loadingQn = s.qn;
  clearTimers();
  if (cur && cur.room) pushHistory();
  room.myBuzz = null; room.frozen = null; room.answered = null; room.stash = null;
  room.audioT0 = null; room.audioQid = null;
  phase = 'loading';
  $('qtext').innerHTML = '<div class="empty">Get ready&hellip;</div>';
  $('answerrow').classList.remove('show');
  $('judge').classList.remove('show');
  $('wikibox').classList.remove('show');
  $('selfgrade').style.display = 'none';
  $('timerfill').style.width = '0%';
  $('taplookup').style.display = 'none';
  setProgress(0); setStatus('', ''); updateButtons();
  const r = ID2ROW.get(s.q.id);
  if (r == null) { $('qtext').innerHTML = '<div class="empty">This question is not in your catalog. Reload the page to update it.</div>'; room.loadingQn = null; return; }
  shardFor(CAT.tossups.set[r]).then(docs => {
    if (!room || room.loadingQn !== s.qn) return;
    room.loadingQn = null;
    const doc = docs.get(s.q.id);
    if (!doc) { $('qtext').innerHTML = '<div class="empty">Could not load this question.</div>'; return; }
    startQuestion(r, doc, { room: true, sent: s.sent, voice: s.voice });
    cur.roomQn = s.qn;
    // Tell the server we have it (and what it needs to know about it): it
    // starts reading once everyone does, at most ROOM_LOAD_CAP_MS in.
    roomSend({ t: 'ready', qn: s.qn, meta: roomMetaOf(cur) });
    const latest = room.snap;
    if (latest.qn !== s.qn) { roomRoute(latest); return; }
    if (latest.phase === 'done') roomRecord(latest, cur);
    roomShow(latest);
  }).catch(err => {
    if (!room || room.loadingQn !== s.qn) return;
    room.loadingQn = null;
    $('qtext').innerHTML = qdataErrorHtml(err);
  });
}
// A buzz is in flight: stop the local reveal where the screen is. The
// buzzer's own screen already stopped at their press (roomBuzz) and stays
// there; recomputing from the clock now would add the words read while the
// buzz went to the server and back. Everyone else stops on what they
// already have (the step timer keeps it current), not on the clock, which
// may be a unit further. The hold lasts until the server's buzzed state
// replaces this reading stretch (roomShow keeps it across any other
// state); the timeout only covers a buzz the server never acted on.
function roomFreeze(by, s) {
  if (!cur || !cur.room) return;
  room.frozen = by;
  room.frozenT0 = s.t0;
  if (room.stepT) { clearTimeout(room.stepT); room.stepT = null; }
  if (cur.voice && audioEl && audioEl.src) {
    if (!room.myBuzz) roomReveal(audioWordIdx());
    try { audioEl.pause(); } catch (e) {}
  }
  roomHold();
  renderQText();
  if (room.frozenT) clearTimeout(room.frozenT);
  room.frozenT = setTimeout(() => {
    room.frozenT = null;
    if (room.frozen === by && room.frozenT0 === s.t0 && room.snap && room.snap.t0 === s.t0) {
      room.frozen = null;
      roomShow(room.snap);
    }
  }, ROOM_FREEZE_MS);
}
// A buzz or pause doesn't take back words a screen already showed. The
// room pauses at the buzzer's own point, but a player the buzz reached a
// moment later may already have the next word; they keep it (roomHold
// notes it where their reveal stopped), and the resumed reading catches
// up to them. Only stopped screens set the floor, so a reveal computed
// on a clock that was still syncing is never kept.
function roomHold() { cur.roomHoldU = Math.max(wordIdx, cur.roomHoldU || 0); }
function roomReveal(u) { wordIdx = Math.max(u, cur.roomHoldU || 0); }
// The visible unit to show now: nothing new until this client's clock has
// synced (a late joiner's first snapshot would otherwise flash the whole
// question).
function roomClockU(s) { return room.clock.synced() ? roomLocalU(s) : wordIdx; }
// The 50ms frame alone would show each unit up to 50ms late, by a varying
// amount, which reads as stutter next to solo play's exact per-word timer.
// So also wake exactly when the next unit is due (voice mode follows the
// audio clock instead).
function roomArmStep(s, u, now) {
  if (room.stepT) { clearTimeout(room.stepT); room.stepT = null; }
  if (cur.voice && audioEl && audioEl.src) return;
  if (u >= cur.units.length) return;
  const due = s.t0 + RR.msUntilUnit(u + 1, s.u0, cur.slow, 60000 / s.wpm, SLOW_FACTOR);
  room.stepT = setTimeout(() => { if (room) { room.stepT = null; roomFrame(); } }, Math.max(0, due - now) + 1);
}
// The visible unit on this client's clock for a reading snapshot.
function roomLocalU(s) {
  if (cur.voice && audioEl && audioEl.src) return audioWordIdx();
  return RR.unitAt(room.clock.now() - s.t0, s.u0, cur.units.length, cur.slow, 60000 / s.wpm, SLOW_FACTOR);
}
function roomShow(s) {
  if (!cur || !cur.room || cur.roomQn !== s.qn) return;
  const me = room.name;
  // A buzz is in flight on this reading stretch: an unrelated snapshot (a
  // settings change) must not restart the reveal under it.
  const held = !!room.myBuzz || (!!room.frozen && s.phase === 'reading' && s.t0 === room.frozenT0);
  if (!held) room.frozen = null;
  cur.liveMarks = roomLiveMarks(s);
  if (s.phase !== 'buzzed' || s.buzzer !== me) { if (!room.myBuzz) $('answerrow').classList.remove('show'); }
  if (s.phase !== 'done') {
    $('judge').classList.remove('show');
    $('selfgrade').style.display = 'none';
    $('wikibox').classList.remove('show');
    $('taplookup').style.display = 'none';
  }
  if (s.phase !== 'reading' && cur.voice && audioEl) { try { audioEl.pause(); } catch (e) {} }
  if ((s.phase === 'paused' || s.phase === 'buzzed') && phase === 'reading') roomHold();
  const last = s.buzzes[s.buzzes.length - 1];
  const lockedMe = s.locked.includes(me);
  if (s.phase === 'loading') {
    phase = 'loading';
    setStatus('', 'Get ready');
    $('qtext').innerHTML = '<div class="empty">Get ready&hellip;</div>';
  } else if (s.phase === 'reading') {
    cur.roomSeen = true;
    phase = 'reading';
    if (held) { /* a buzz is in flight: stay frozen until it resolves */ }
    else {
      buzzAt = last ? last.u : null;
      if (cur.voice) roomPlayAudio(s);
      else roomReveal(roomClockU(s));
      renderQText();
    }
    if (lockedMe) setStatus('done-w', (last && last.name === me ? 'Wrong ' + fmtPts(last.pts) + '. ' : '') + 'Locked out');
    else if (last && last.res === 'W') setStatus('reading', last.name + ' ' + fmtPts(last.pts) + ' · keep listening');
    else setStatus('reading', roomGraceEnd(s) != null && room.clock.now() >= roomGraceEnd(s) - ROOM_GRACE_MS ? 'Buzz window' : cur.voice ? 'Reading aloud' : 'Reading');
  } else if (s.phase === 'paused') {
    phase = 'paused';
    roomReveal(s.pausedAt); renderQText();
    setStatus('reading', 'Paused');
  } else if (s.phase === 'buzzed') {
    phase = 'buzzed';
    room.myBuzz = null;
    roomReveal(s.pausedAt); buzzAt = s.buzzU;
    if (s.buzzer === me) cur.firstBuzzAt = s.buzzU;
    renderQText();
    if (s.buzzer === me) {
      const round = s.qn + ':' + s.buzzes.length + ':' + (s.prompt ? s.prompt.n : 0);
      if (room.stash != null && !s.prompt) {
        roomSend({ t: 'answer', text: room.stash });
        room.stash = null; room.answered = round;
      }
      if (room.answered === round) {
        $('answerrow').classList.remove('show');
        setStatus('buzzed', 'Checking…');
      } else {
        if (!$('answerrow').classList.contains('show')) {
          $('answerrow').classList.add('show');
          $('answerinput').value = '';
          $('answerinput').focus();
        }
        if (s.prompt) {
          setStatus('buzzed', s.prompt.text ? 'Prompt: ' + s.prompt.text : 'Prompt: be more specific');
          $('verdict').className = 'verdict p';
          $('verdict').innerHTML = buzzLineHtml({ badge: 'Prompt', cls: 'prompt', name: 'You', said: s.prompt.said,
            note: (s.prompt.text ? s.prompt.text + '. ' : '') + 'Try again:' });
          $('judge').classList.add('show');
          $('answerline').innerHTML = '';
        } else setStatus('buzzed', 'Buzzed. Answer?');
      }
    } else {
      setStatus('buzzed', s.buzzer + (s.prompt ? ' was prompted' : ' buzzed'));
    }
  } else if (s.phase === 'done') {
    roomFinish(s);
  }
  roomLiveRender();   // after the answer box settled: it decides whether our own live line shows
  roomArmFlush(s);
  renderRoomBar(); updateButtons();
}
// Question over: the full text with the deciding buzz marked, the verdict
// line for the room, and (host only) override buttons for the last buzz.
function roomFinish(s) {
  const me = room.name;
  phase = 'done';
  stopAudio();
  $('answerrow').classList.remove('show');
  wordIdx = cur.units.length;
  const mine = s.buzzes.find(b => b.name === me && b.res);
  const win = s.buzzes.find(b => b.res === 'C');
  const last = s.buzzes[s.buzzes.length - 1];
  const mark = mine || win || last;
  cur.roomFinal = { buzzes: s.buzzes, voided: s.voided, me };   // marks + the previous-question card
  buzzAt = mark ? mark.u : null;
  renderQText();
  $('judge').classList.add('show');
  // The buzz lines stay in the list under the question (roomLiveRender);
  // repeating them here would show each one twice.
  $('verdict').className = 'verdict';
  $('verdict').innerHTML = '';
  $('answerline').innerHTML = answerHTML(cur.q.a);
  if (s.voided) setStatus('dead', 'Skipped');
  else if (mine) setStatus(mine.res === 'C' ? 'done-c' : 'done-w',
    (mine.res === 'C' ? (mine.pts >= 15 ? 'Power!' : 'Correct') : 'Wrong') + ' ' + fmtPts(mine.pts));
  else setStatus('dead', win ? win.name + ' got it' : 'Dead');
  const sg = $('selfgrade');
  const ob = !s.voided ? last : null;   // anyone can correct the checker (roomOverride)
  sg.style.display = ob ? 'flex' : 'none';
  if (ob) {
    $('sg-right').textContent = 'Mark ' + (ob.name === me ? 'me' : ob.name) + ' right';
    $('sg-wrong').textContent = 'Mark ' + (ob.name === me ? 'me' : ob.name) + ' wrong';
    $('sg-right').classList.toggle('on', ob.res === 'C');
    $('sg-wrong').classList.toggle('on', ob.res === 'W');
  }
  $('m-set').textContent = cur.q.setName || '';
  $('m-src').textContent = srcLine(cur.q);
  $('taplookup').style.display = '';
  showWiki();
  if (typeof syncSession === 'function') syncSession();
}
// A finished room question as buzz lines: every judged buzz in order.
function roomVerdictHtml(f) {
  const lines = f.buzzes.filter(b => b.res).map(b => buzzLineHtml({
    cls: b.res === 'C' ? 'ok' : 'neg', name: b.name === f.me ? 'You' : b.name, said: b.said || '(no answer)',
    note: fmtPts(b.pts) + (b.res === 'C' && b.pts >= 15 ? ', power' : '') }));
  if (f.voided) lines.push(buzzLineHtml({ badge: 'Skipped', cls: 'none' }));
  else if (!f.buzzes.some(b => b.res === 'C')) lines.push(buzzLineHtml({ badge: 'Dead', cls: 'none' }));
  return lines.join('');
}
// Buzz marks while a room question is live: judged buzzes (red) plus the
// one being answered (blue), yours included before the server confirms it.
function roomLiveMarks(s) {
  const me = room.name, who = n => n === me ? 'You' : n;
  const ms = s.buzzes.filter(b => b.res).map(b => ({ u: b.u, cls: b.res === 'C' ? 'ok' : 'neg', label: who(b.name) }));
  if (s.phase === 'buzzed' && s.buzzer) ms.push({ u: s.buzzU, cls: 'live', label: who(s.buzzer) });
  else if (room.myBuzz) ms.push({ u: room.myBuzz.u, cls: 'live', label: 'You' });
  return ms;
}
// This player's LOG row for a finished room question (once per question;
// a host override of our buzz regrades the row in place).
function roomRecord(s, live) {
  const me = room.name, key = s.epoch + ':' + s.qn;
  if (s.voided && !s.buzzes.some(b => b.name === me && b.res)) return;   // skipped, nothing of ours
  const mine = s.buzzes.find(b => b.name === me && b.res);
  if (room.recorded.has(key)) {
    if (live.heard) {   // a host override may have changed who got it
      const win = s.buzzes.find(b => b.res === 'C');
      live.heard.by = win ? win.name : null;
      saveHeard();
      if (typeof syncSession === 'function') syncSession();
    }
    if (mine && live.rec && live.rec.res !== mine.res) {
      live.res = mine.res;
      live.rec.res = mine.res;
      live.rec.pow = mine.res === 'C' && mine.pts >= 15;
      saveLog();
      if (typeof syncSession === 'function') syncSession();
    }
    return;
  }
  let res = null;
  if (mine) res = mine.res;
  else if (!s.buzzes.some(b => b.res === 'C') && live.roomSeen) res = 'D';
  if (!res) { room.recorded.add(key); roomHeard(live, s); return; }
  room.recorded.add(key);
  const keep = { cur, buzzAt };
  cur = live;
  cur.firstBuzzAt = mine ? mine.u : null;
  buzzAt = mine ? mine.u : null;
  cur.userRaw = mine ? (mine.said || null) : null;
  cur.res = res;
  record(res);
  cur = keep.cur; buzzAt = keep.buzzAt;
}
// A finished room question this player has no LOG row for: keep it in the
// heard list (History tab, session column, unseen-first queue).
function roomHeard(live, s) {
  const q = live.q, win = s.buzzes.find(b => b.res === 'C');
  const rec = {
    id: q.id, t: q.slug || null, ans: answerKey(q.a, q.as) || null,
    aDisp: (q.as || '').split('[')[0].split('(')[0].trim() || q.as || '',
    cat: q.cat, sub: q.sub, section: q.section || null, diff: q.d,
    by: win ? win.name : null, room: true, ts: Date.now(),
  };
  HEARD_LOG.push(rec);
  if (HEARD_LOG.length > HEARD_MAX) HEARD_LOG.splice(0, HEARD_LOG.length - HEARD_MAX);
  saveHeard();
  sessionHeard.push(rec);
  live.rec = rec; live.heard = rec;   // the session column can open it again
  if (typeof syncSession === 'function') syncSession();
}
// Read-aloud in a room: every client plays its own copy of the audio,
// seeked to where the host's clock says the voice is (a0 = audio time at
// server time t0; null = the start of the read portion). A file that
// can't play degrades this client to the text clock.
function roomPlayAudio(s) {
  if (room.audioT0 === s.t0 && audioEl.src) return;   // already scheduled for this stretch
  room.audioT0 = s.t0;
  const mine = cur;
  const degrade = () => {
    if (cur !== mine || !cur.voice) return;
    cur.voice = false; room.audioT0 = null;
    if (room.snap && room.snap.phase === 'reading') { wordIdx = roomLocalU(room.snap); renderQText(); }
  };
  if (room.audioQid !== cur.q.id || !audioEl.src) { audioEl.src = audioSrcFor(cur.q.id); room.audioQid = cur.q.id; }
  audioEl.onended = audioEl.ontimeupdate = null;
  audioEl.onerror = degrade;
  audioEl.playbackRate = s.vrate || 1;
  try { audioEl.preservesPitch = true; } catch (e) {}
  // Nothing left to read (a buzz in the buzz window after the voice had
  // finished): stay at the end so the buzz window resumes. play() on a
  // finished element would start the whole question over.
  const atEnd = () => {
    const d = audioEl.duration;
    if (!(audioEl.ended || (isFinite(d) && audioEl.currentTime >= d - 0.05))) return false;
    try { audioEl.pause(); } catch (e) {}
    wordIdx = cur.units.length; renderQText();
    return true;
  };
  const go = () => {
    if (cur !== mine || !room || room.audioT0 !== s.t0 || phase !== 'reading') return;
    const start = cur.startSent > 0 && cur.audioMap ? (audioTimeForDispWord(cur.audioMap, cur.skipWords) || 0) : 0;
    // A resume carries the host's audio position (a0); without one (the
    // host's own audio had failed) it's derived from the text position,
    // never from the top.
    const base = s.a0 != null ? s.a0 : s.u0 > 0 ? roomAudioTimeForUnit(s.u0, start) : start;
    if (s.a0 == null && !(s.u0 > 0)) cur.audioStart = base;
    const now = room.clock.now();
    const at = base + Math.max(0, now - s.t0) / 1000 * (s.vrate || 1);
    const seek = () => {
      const d = audioEl.duration;
      try { audioEl.currentTime = isFinite(d) ? Math.min(at, d) : at; } catch (e) {}
    };
    if (audioEl.readyState >= 1) seek(); else audioEl.onloadedmetadata = seek;
    const play = () => {
      if (cur !== mine || !room || room.audioT0 !== s.t0 || phase !== 'reading' || room.frozen || room.myBuzz) return;
      if (s.u0 > 0 && atEnd()) return;
      audioEl.play().catch(degrade);
    };
    if (now < s.t0) setTimeout(play, s.t0 - now); else play();
  };
  if (s.a0 == null && cur.startSent > 0 && cur.mapReady) cur.mapReady.then(go, go); else go();
}
// Audio time at which reveal unit u is reached: the start of the display
// word holding it (via the sidecar map), else proportional.
function roomAudioTimeForUnit(u, fallback) {
  let k = 0;
  while (k + 1 < cur.unitStarts.length && cur.unitStarts[k + 1] <= u) k++;
  if (cur.audioMap) {
    const t = audioTimeForDispWord(cur.audioMap, cur.skipWords + k);
    if (t != null) return t;
  }
  const d = audioEl.duration;
  return isFinite(d) && d > 0 ? d * Math.min(1, u / Math.max(1, cur.units.length)) : fallback;
}
// 20 fps: advance the text reveal from the room clock, drive the timer
// bar (buzz window / answer countdown), and let the host notice the end
// of the reading.
function roomFrame() {
  if (!room) return;
  roomTimer();
  if (!cur || !cur.room) return;
  const s = room.snap;
  if (!s || cur.roomQn !== s.qn) return;
  const now = room.clock.now();
  if (s.phase === 'reading' && phase === 'reading' && !room.frozen && !room.myBuzz) {
    const u = roomLocalU(s);
    const was = wordIdx;
    roomReveal(room.clock.synced() ? u : wordIdx);
    if (wordIdx !== was) renderQText();
    roomArmStep(s, u, now);
    // Read-aloud: only the players hear the audio end, so they say so.
    if (s.voice && cur.voice && audioEl && audioEl.ended && s.graceEnd == null && room.endedSent !== s.t0) {
      room.endedSent = s.t0;
      roomSend({ t: 'ended' });
    }
  }
  let fill = 0;
  const ge = s.phase === 'reading' ? roomGraceEnd(s) : null;
  if (ge != null && now >= ge - ROOM_GRACE_MS) fill = 1 - (ge - now) / ROOM_GRACE_MS;
  else if (s.phase === 'buzzed' && s.answerEnd) fill = (now - s.answerStart) / Math.max(1, s.answerEnd - s.answerStart);
  $('timerfill').style.width = Math.max(0, Math.min(100, fill * 100)) + '%';
}
/* --- player actions --- */
function roomMain() {
  if (phase === 'reading') roomBuzz();
  else if (phase === 'idle' || phase === 'done') roomNext();
}

// Shared controls: anyone can start, advance, skip, pause and resume.
function roomNext() {
  const s = room.snap;
  if (s && !(s.phase === 'idle' || s.phase === 'done')) return;
  roomSend({ t: 'next', picks: roomPicks() });
}
function roomSkip() {
  const s = room.snap;
  if (s && s.q && (s.phase === 'loading' || s.phase === 'reading' || s.phase === 'paused'))
    roomSend({ t: 'skip', picks: roomPicks() });
}
function roomPause() {
  const s = room.snap;
  if (!s || !(s.phase === 'reading' || s.phase === 'paused')) return;
  roomSend({ t: 'pause', u: s.phase === 'reading' && cur && cur.roomQn === s.qn ? roomLocalU(s) : null });
}
// Up to five questions from this reader's queue (built under the room's
// settings) that the room hasn't played lately; the server plays the
// first it can use and announces the next for everyone to prefetch.
function roomPicks(peek) {
  const s = room.snap, played = new Set((s && s.recent) || []);
  if (s && s.q) played.add(s.q.id);
  if (s && s.next) played.add(s.next.id);
  const out = [];
  if (!CAT) return out;
  let first = -1;
  for (let k = qpos + 1; k < queue.length && out.length < 5; k++) {
    const id = CAT.tossups.id[queue[k]];
    if (played.has(id) || out.some(p => p.id === id)) continue;
    if (first < 0) first = k;
    out.push({ id, voice: !!(audioMode() && hasAudio(id)) });
  }
  if (first >= 0 && !peek) qpos = first;
  return out;
}

// Deadlines run on the server's clock, but nothing there wakes it: each
// client nudges it when the next one passes on its own synced clock (and
// again every 400 ms while nothing changes — clocks differ by a few ms).
function roomArmTick(s) {
  clearTimeout(room.tickT); room.tickT = null;
  let due = null;
  if (s.phase === 'loading' && s.loadAt) due = s.loadAt + ROOM_LOAD_CAP_MS;
  else if (s.phase === 'reading') due = s.graceEnd != null ? s.graceEnd : s.readEnd;
  else if (s.phase === 'buzzed') due = s.answerEnd;
  if (due == null) return;
  const seq = s.seq;
  let tries = 0;
  const fire = () => {
    if (!room) return;
    room.tickT = null;
    if (!room.snap || room.snap.seq !== seq || tries++ > 10) return;
    roomSend({ t: 'tick' });
    room.tickT = setTimeout(fire, 400);
  };
  // a little spread so a room's clients don't all land at once
  room.tickT = setTimeout(fire, Math.max(0, due - room.clock.now()) + 30 + Math.floor(Math.random() * 120));
}

// The countdown above the players table (and in the room bar when the
// side column is hidden): answer time while someone answers, the buzz
// window after the reading. Tenths, like qbreader's.
function roomGraceEnd(s) {
  return s.graceEnd != null ? s.graceEnd : s.readEnd != null ? s.readEnd + ROOM_GRACE_MS : null;
}
function roomTimer() {
  const s = room.snap;
  let left = null;
  if (s) {
    const now = room.clock.now();
    if (s.phase === 'buzzed' && s.answerEnd) left = s.answerEnd - now;
    else if (s.phase === 'reading') {
      const ge = roomGraceEnd(s);
      if (ge != null && now >= ge - ROOM_GRACE_MS) left = ge - now;
    }
  }
  const txt = left == null ? '' : (Math.max(0, left) / 1000).toFixed(1);
  if (txt === room.timerTxt) return;
  room.timerTxt = txt;
  const html = txt ? txt.replace(/(\.\d)$/, '<small>$1</small>') : '';
  for (const id of ['roomtimer', 'rbtimer']) { const el = $(id); if (el) el.innerHTML = html; }
}

/* --- the room feed (qbreader's room history) ---
   One list under the question, newest on top: chat, game events, buzz
   lines (the answer typed live, then the verdict), and each finished
   question as a collapsed card. Items come from the server's state with
   ids, so lines are added and updated in place, never redrawn (an open
   card stays open). */
const roomWho = n => (room && n === room.name ? 'You' : n);
function roomFeed(s) {
  const box = $('chatlog'), els = room.feedEls, keep = new Set();
  for (const it of s.feed || []) {
    keep.add(it.i);
    const el = els.get(it.i);
    if (el && it.k === 'card') continue;   // cards never change
    const key = JSON.stringify(it) + (it.i === s.live ? '|live' : '');
    if (el && el.dataset.key === key) continue;
    const fresh = roomFeedEl(it, s);
    if (!fresh) continue;
    fresh.dataset.key = key;
    const lv = !el && it.k === 'chat' ? room.chatLive.get(it.name) : null;
    if (el) el.replaceWith(fresh);
    else if (lv) { lv.replaceWith(fresh); room.chatLive.delete(it.name); }   // sent: takes its live line's place
    else box.prepend(fresh);
    els.set(it.i, fresh);
  }
  for (const [i, el] of els) if (!keep.has(i)) { el.remove(); els.delete(i); }
}
function roomFeedEl(it, s) {
  if (it.k === 'card') return roomCardEl(it);
  const el = document.createElement('div');
  if (it.k === 'buzz') {
    el.className = 'fl fbuzz';
    el.innerHTML = roomBuzzLineHtml(it, s);
    return el;
  }
  if (it.k === 'chat') {
    el.className = 'fl fchat' + (it.name === room.name ? ' me' : '');
    el.innerHTML = '<b>' + esc(it.name) + '</b> ' + esc(it.text);
    return el;
  }
  const t = roomEventText(it);
  if (t == null) return null;
  el.className = 'fl fev';
  el.innerHTML = '<b>' + esc(roomWho(it.name)) + '</b> ' + esc(t);
  return el;
}
function roomEventText(it) {
  switch (it.k) {
    case 'join': return 'joined the game';
    case 'leave': return 'left the game';
    case 'next': return 'started the next tossup';
    case 'buzzed': return 'buzzed';
    case 'verdict': return (it.res === 'C' ? 'correctly' : 'incorrectly') + ' answered for '
      + (it.pts < 0 ? '−' + Math.abs(it.pts) : it.pts) + ' points';
    case 'prompt': return it.text ? 'was prompted with “' + it.text + '”' : 'was prompted';
    case 'pause': return 'paused the game';
    case 'resume': return 'unpaused the game';
    case 'override': return 'marked ' + (it.who === room.name ? 'your' : it.who + '’s') + ' answer '
      + (it.res === 'C' ? 'correct' : 'wrong');
    case 'cfg': return roomCfgText(it);
  }
  return null;
}
function roomCfgText(it) {
  switch (it.what) {
    case 'wpm': return 'changed the reading speed to ' + it.v + ' wpm';
    case 'diffs': return it.v && it.v.length ? 'set the difficulties to ' + it.v.join(', ') : 'cleared the difficulties';
    case 'cats': return 'updated the categories';
    case 'set': {
      const st = it.v && CAT ? CAT.sets.find(x => x.slug === it.v) : null;
      return it.v ? 'changed the set to ' + (st ? st.name : it.v) : 'cleared the set';
    }
    case 'sent': return it.v ? 'set reading to the last ' + it.v + ' sentence' + (it.v > 1 ? 's' : '') : 'set reading to full questions';
    case 'voice': return it.v ? 'turned read-aloud on' : 'turned read-aloud off';
    case 'vrate': return 'changed the read-aloud speed to ' + it.v + '×';
  }
  return 'changed the settings';
}
// A buzz line: blue while answering (the answer typed live), yellow on a
// prompt, then green or red with the verdict.
function roomBuzzLineHtml(it, s) {
  const name = roomWho(it.name);
  if (it.res) return buzzLineHtml({ cls: it.res === 'C' ? 'ok' : 'neg', name, said: it.said || '(no answer)',
    tag: it.res === 'C' ? 'Correct' : 'Incorrect', tagCls: it.res === 'C' ? 'ok' : 'neg' });
  if (it.prompt != null) return buzzLineHtml({ badge: 'Prompt', cls: 'prompt', name, said: it.said,
    note: it.prompt || '' });
  if (s && it.i === s.live && s.phase === 'buzzed') {
    const mine = it.name === room.name;
    const t = mine ? $('answerinput').value.trim()
      : (room.typing && room.typing.name === it.name ? room.typing.text.trim() : '');
    return buzzLineHtml({ cls: 'live', name, said: t });
  }
  return buzzLineHtml({ cls: 'none', name, said: it.said || '' });
}
// The answer being typed: only its line changes.
function roomLiveRender() {
  const s = room && room.snap;
  if (!s || s.live == null) return;
  const el = room.feedEls.get(s.live);
  const it = (s.feed || []).find(x => x.i === s.live);
  if (el && it) el.innerHTML = roomBuzzLineHtml(it, s);
}
// A finished question's card: the one this reader saw (its history entry,
// so Previous/K opens it too), or — played before we joined — one that
// loads the question when opened.
function roomCardEl(it) {
  const final = { buzzes: it.buzzes || [], voided: !!it.voided, me: room.name };
  const b = final.buzzes;
  const mark = b.find(x => x.name === final.me && x.res) || b.find(x => x.res === 'C') || b[b.length - 1];
  let h = history.find(x => x.snap && x.snap.room && x.snap.roomQn === it.qn && x.snap.q.id === it.id && !x.carded);
  if (h) { h.snap.roomFinal = final; h.buzzAt = mark ? mark.u : null; }
  else {
    h = { snap: null, lazy: { id: it.id, ans: it.ans || '', sent: it.sent || 0, final }, buzzAt: mark ? mark.u : null,
      res: null, hid: ++histSeq };
    history.unshift(h);   // older than anything this reader played here
  }
  h.carded = true;
  return qhistEl(h);
}
function roomCardLoad(h) {
  const L = h.lazy, r = L && CAT ? ID2ROW.get(L.id) : null;
  if (r == null) return Promise.resolve();
  return shardFor(CAT.tossups.set[r]).then(docs => {
    const doc = docs.get(L.id);
    if (!doc) return;
    h.snap = questionSnap(r, doc, { room: true, sent: L.sent, voice: false });
    h.snap.roomFinal = L.final;
    const el = $('qh-' + h.hid);
    if (el) el.querySelector('.qh-head').outerHTML = qhistHeadHtml(h);
  }).catch(() => {});
}

// The buzzer's answer box: send its text as it changes, at most every
// 150ms with a trailing send so the last keystroke always lands.
function roomTyping() {
  const s = room.snap;
  if (!(room.myBuzz || (s && s.phase === 'buzzed' && s.buzzer === room.name))) return;
  roomLiveRender();
  const send = () => {
    room.typingAt = Date.now(); room.typingT = null;
    if (room) roomSend({ t: 'typing', text: $('answerinput').value.slice(0, 300) });
  };
  const wait = 150 - (Date.now() - (room.typingAt || 0));
  if (wait <= 0) send(); else if (!room.typingT) room.typingT = setTimeout(send, wait);
}
// Our answer box at the deadline: send its text once more just before
// time runs out, so what's typed in the last moments gets judged (on a
// time-out the server judges the latest typed text) and isn't lost to the
// 150ms typing throttle.
const ROOM_FLUSH_LEAD_MS = 300;
function roomArmFlush(s) {
  if (room.flushT) { clearTimeout(room.flushT); room.flushT = null; }
  if (!s || s.phase !== 'buzzed' || s.buzzer !== room.name || !s.answerEnd) return;
  room.flushT = setTimeout(() => {
    if (!room) return;   // left the room meanwhile
    room.flushT = null;
    const c = room.snap;
    if (c && c.phase === 'buzzed' && c.buzzer === room.name && $('answerrow').classList.contains('show'))
      roomSend({ t: 'typing', text: $('answerinput').value.slice(0, 300) });
  }, Math.max(0, s.answerEnd - room.clock.now() - ROOM_FLUSH_LEAD_MS));
}
// qbreader's live chat: what someone is typing shows in the feed as they
// type, and the sent message takes its place.
function roomChatLive(name, text) {
  const el = room.chatLive.get(name);
  if (!text) { if (el) { el.remove(); room.chatLive.delete(name); } return; }
  const html = '<b>' + esc(name) + '</b> ' + esc(text);
  if (el) { el.innerHTML = html; return; }
  const fresh = document.createElement('div');
  fresh.className = 'fl fchat flive';
  fresh.innerHTML = html;
  $('chatlog').prepend(fresh);
  room.chatLive.set(name, fresh);
}
// Our chat box as typed, at most every 100 ms (the last keystroke always
// goes out).
function roomChatTyping() {
  if (!room) return;
  const send = () => {
    room.chatTypT = null;
    if (!room) return;
    const text = $('chatinput').value.trim().slice(0, 300);
    if (text === room.chatSent) return;
    room.chatTypAt = Date.now(); room.chatSent = text;
    roomSend({ t: 'chat_typing', text });
  };
  const wait = 100 - (Date.now() - (room.chatTypAt || 0));
  if (wait <= 0) send(); else if (!room.chatTypT) room.chatTypT = setTimeout(send, wait);
}
function roomChatOpen() {
  if (!room) return;
  $('chatrow').hidden = false;
  $('chatinput').focus();
}
// Closing without sending throws the message away (and its live line).
function roomChatClose() {
  if (room && $('chatinput').value) { $('chatinput').value = ''; roomChatTyping(); }
  $('chatrow').hidden = true;
  $('chatinput').blur();
}
function roomChatSend() {
  const inp = $('chatinput');
  const text = inp.value.trim();
  if (!room || !text) return;
  clearTimeout(room.chatTypT); room.chatTypT = null;
  roomSend({ t: 'chat', text: text.slice(0, 300) });
  room.chatSent = '';   // the sent line replaces the live one for everyone
  inp.value = '';
}
function roomBuzz() {
  const s = room.snap;
  if (!s || s.phase !== 'reading' || !cur || cur.roomQn !== s.qn) return;
  if (s.locked.includes(room.name) || room.myBuzz || room.frozen) return;
  if (room.stepT) { clearTimeout(room.stepT); room.stepT = null; }
  // The claim is what this screen shows, which may run a word ahead of the
  // clock right after a resume (roomReveal).
  roomReveal(roomClockU(s));
  roomHold();
  const u = wordIdx;
  room.myBuzz = { u };
  cur.liveMarks = roomLiveMarks(s);
  if (cur.voice && audioEl) { try { audioEl.pause(); } catch (e) {} }
  buzzAt = u;
  renderQText();
  roomSend({ t: 'buzz', u });
  setStatus('buzzed', 'Buzzed. Answer?');
  $('answerrow').classList.add('show');
  $('answerinput').value = '';
  $('answerinput').focus();
  updateButtons();
  // The server always answers (winner or rejection); this only covers a
  // socket that dropped mid-buzz.
  const mineBuzz = room.myBuzz;
  setTimeout(() => {
    if (room && room.myBuzz === mineBuzz) { room.myBuzz = null; room.stash = null; if (room.snap) roomShow(room.snap); }
  }, 4000);
}
function roomSubmit() {
  const raw = $('answerinput').value.trim();
  const s = room.snap;
  $('answerrow').classList.remove('show');
  roomLiveRender();   // our line takes the answer box's place while it's checked
  setStatus('buzzed', 'Checking…');
  if (s && s.phase === 'buzzed' && s.buzzer === room.name) {
    roomSend({ t: 'answer', text: raw });
    room.answered = s.qn + ':' + s.buzzes.length + ':' + (s.prompt ? s.prompt.n : 0);
  } else if (room.myBuzz) room.stash = raw;   // sent once the server confirms the buzz
}

// Anyone can correct the checker on the finished question's last answer;
// the feed says who did.
function roomOverride(res) {
  const s = room.snap;
  if (s && s.phase === 'done' && !s.voided) roomSend({ t: 'override', res });
}

/* --- shared settings ---
   The room's settings live on the room server (state.cfg; keys must match
   rooms/worker.mjs CFG_KEYS). Every player's controls and queue mirror
   them (roomCfgView), and editing them works as usual: the edit goes to
   the server (savePrefs/syncPills -> roomPillsChanged), which logs it in
   the feed and sends it to everyone — so the next question follows. Drill
   (built from your own history) and multibuzz (rooms use lockouts) aren't
   shared. */
const ROOM_CFG_KEYS = ['wpm', 'sent', 'dist', 'distSub', 'useDist', 'exactDist', 'voice', 'vrate',
  'cats', 'subsOff', 'altsOff', 'diffs', 'sections', 'set'];
function roomCfg() {
  const p = prefsObject(), o = {};
  for (const k of ROOM_CFG_KEYS) o[k] = p[k];
  return o;
}

// Any settings change while in a room is a change for the room (savePrefs
// and syncPills land here); this device's saved settings stay as they
// were and come back on leaving.
function roomPillsChanged() { if (room && !room.applying) roomCfgEdited(); }
function roomCfgEdited() {
  room.cfgDirty = Date.now();
  clearTimeout(room.cfgTimer);
  room.cfgTimer = setTimeout(() => { if (room) roomSend({ t: 'cfg', cfg: roomCfg() }); }, 300);
}
// Mirror the room's settings into this reader: its controls and its queue
// (whoever presses Next picks from it).
function roomCfgView(s) {
  if (!s.cfg || !CAT) return;
  const key = JSON.stringify(s.cfg);
  if (key === room.cfgKey) return;
  // Our own edit is on its way: don't snap the controls back to the
  // settings from before it; look again once it has landed.
  if (room.cfgDirty && Date.now() - room.cfgDirty < 1500) {
    clearTimeout(room.cfgLater);
    room.cfgLater = setTimeout(() => { if (room && room.snap) roomCfgView(room.snap); }, 1600);
    return;
  }
  room.cfgKey = key;
  room.applying = true;
  try {
    applyPrefsObject(s.cfg);
    settings.drill = false;   // picks follow the room's settings, not your drill queue
    syncControls();
    renderFilters();
    rebuildQueue();
  } finally { room.applying = false; }
  if (settings.voice && !AUDIO_HAVE) loadAudioIndex().then(() => { if (room) { renderFilters(); rebuildQueue(); } }, () => {});
}

/* --- UI: buttons, scoreboard strip, the Multiplayer popover --- */
function roomButtons() {
  const main = $('mainbtn'), s = room.snap;
  const lockedMe = !!(s && s.locked && s.locked.includes(room.name));
  if (phase === 'reading') { main.textContent = lockedMe ? 'Locked out' : 'Buzz'; main.disabled = lockedMe || !!room.myBuzz || !!room.frozen; }
  else if (phase === 'paused' || phase === 'buzzed') { main.textContent = 'Buzz'; main.disabled = true; }
  else if (phase === 'loading') { main.textContent = 'Get ready…'; main.disabled = true; }
  else { main.textContent = phase === 'idle' ? 'Start' : 'Next question'; main.disabled = false; }
  main.classList.toggle('big', phase !== 'done');
  main.dataset.kbd = phase === 'reading' ? 'Space' : (phase === 'done' || phase === 'idle') ? 'N' : '';
  const sp = s ? s.phase : 'idle';
  $('pausebtn').disabled = !(sp === 'reading' || sp === 'paused');
  $('pausebtn').textContent = sp === 'paused' ? 'Resume' : 'Pause';
  $('skipbtn').disabled = !(s && s.q) || sp === 'idle' || sp === 'done' || sp === 'buzzed';   // not mid-answer
  // The row above the question: Start / Skip / Next in one button, as on
  // qbreader, and Buzz on its own.
  const nx = $('rc-next'), live = !(sp === 'idle' || sp === 'done');
  nx.textContent = live ? 'Skip' : sp === 'idle' ? 'Start' : 'Next';
  nx.dataset.kbd = live ? 'S' : 'N';
  nx.disabled = live && $('skipbtn').disabled;
  $('rc-pause').disabled = $('pausebtn').disabled;
  $('rc-pause').textContent = $('pausebtn').textContent;
  const bz = $('rc-buzz');
  bz.textContent = phase === 'reading' && lockedMe ? 'Locked out' : 'Buzz';
  bz.disabled = !(phase === 'reading' && !lockedMe && !room.myBuzz && !room.frozen);
  const prev = $('prevbtn');
  if (prev) prev.disabled = !history.length;
  syncMobileBar();
  if (typeof syncQPane === 'function') syncQPane();
  if (typeof syncSession === 'function') syncSession();
}

function renderRoomBar() {
  const el = $('roombar');
  const pl = $('pl-room');
  if (!room) {
    el.hidden = true; el.innerHTML = '';
    if (pl) pl.textContent = 'Multiplayer';
    renderScoreboard();
    return;
  }
  const s = room.snap && room.snap.kind === 'reader' ? room.snap : null;
  const scores = (s && s.scores) || {};
  const names = new Set([...room.roster.keys(), ...Object.keys(scores)]);
  const buzzer = s && s.phase === 'buzzed' ? s.buzzer : null;
  const locked = new Set(s ? s.locked : []);
  const rows = [...names].map(n => ({ n, st: scores[n] || { pts: 0, p: 0, g: 0, n: 0 }, on: room.roster.has(n) }))
    .sort((a, b) => b.st.pts - a.st.pts || a.n.localeCompare(b.n));
  let html = '<button class="rcode" id="rm-open" title="Room menu">' + esc(room.room) + '</button>';
  html += rows.map(r => '<span class="rp' + (r.n === room.name ? ' me' : '') + (r.n === buzzer ? ' buzz' : '')
    + (locked.has(r.n) ? ' out' : '') + (r.on ? '' : ' off') + '" title="' + r.st.p + ' powers · ' + r.st.g + ' gets · ' + r.st.n + ' negs'
    + (r.on ? '' : ' · left') + '">' + esc(r.n) + ' <b>' + r.st.pts + '</b></span>').join('');
  if (!room.sock.open()) html += '<span class="rwarn">Reconnecting&hellip;</span>';
  html += '<span class="rbtimer" id="rbtimer"></span>';
  el.innerHTML = html;
  el.hidden = false;
  room.timerTxt = null; roomTimer();
  $('rm-open').onclick = e => { e.stopPropagation(); togglePop('room', $('pill-room')); };
  if (pl) pl.textContent = room.room + ' · ' + room.roster.size;
  renderScoreboard();
}

function renderRoomPanel() {
  const body = $('roompanel');
  if (!body) return;
  if (!room) {
    let name = '';
    try { name = localStorage.getItem(ROOM_NAME) || ''; } catch (e) {}
    const pre = RR.normRoom(new URLSearchParams(location.search).get('room')) || RR.randomRoom();
    body.innerHTML = '<h2>Play with friends</h2>'
      + '<label class="setting">Your name <input id="rm-name" type="text" maxlength="24" autocomplete="nickname" value="' + esc(name) + '"></label>'
      + '<label class="setting">Room <input id="rm-room" type="text" maxlength="32" autocomplete="off" spellcheck="false" value="' + esc(pre) + '"></label>'
      + '<div class="hint rmurl" id="rm-url"></div>'
      + '<div class="rmrow"><button class="btn primary" id="rm-join">Join</button></div>'
      + '<div class="hint rmerr" id="rm-err"></div>';
    const nameOf = () => ($('rm-name').value.trim().slice(0, 24) || 'Player');
    const err = t => { $('rm-err').textContent = t; };
    const url = () => {
      const r = RR.normRoom($('rm-room').value);
      $('rm-url').textContent = r ? RR.joinUrl(r, roomServerParam()) : '';
    };
    const keep = e => { e.stopPropagation(); if (e.key === 'Enter') $('rm-join').click(); };   // typing must not buzz/skip
    $('rm-name').addEventListener('keydown', keep);
    $('rm-room').addEventListener('keydown', keep);
    $('rm-room').addEventListener('input', url);
    url();
    $('rm-join').onclick = () => {
      const r = RR.normRoom($('rm-room').value);
      if (!r) { err('Room names use letters, digits and dashes.'); return; }
      roomUnlockAudio();
      roomEnter({ room: r, name: nameOf(), server: roomServerParam() });
      POPS.room && POPS.room.close();
    };
    return;
  }
  const link = RR.joinUrl(room.room, room.server);
  body.innerHTML = '<h2>' + esc(room.room) + '</h2>'
    + '<div class="rmrow"><input id="rm-link" type="text" readonly value="' + esc(link) + '" aria-label="Room link">'
    + '<button class="btn" id="rm-copy">Copy link</button></div>'
    + '<div class="hint">Playing as <b>' + esc(room.name) + '</b>.</div>'
    + '<div class="rmrow"><button class="btn" id="rm-leave">Leave room</button></div>';
  $('rm-link').addEventListener('keydown', e => e.stopPropagation());
  $('rm-copy').onclick = () => {
    const done = () => { $('rm-copy').textContent = 'Copied'; setTimeout(() => { if ($('rm-copy')) $('rm-copy').textContent = 'Copy link'; }, 1500); };
    if (navigator.clipboard) navigator.clipboard.writeText(link).then(done, () => { $('rm-link').select(); });
    else $('rm-link').select();
  };
  $('rm-leave').onclick = () => {
    roomLeave(false);
    POPS.room && POPS.room.close();
  };
}

function roomServerParam() {
  const s = new URLSearchParams(location.search).get('server');
  // any https room server (self-hosted), or a local `wrangler dev` for testing
  return s && /^(https:\/\/|http:\/\/(localhost|127\.0\.0\.1)(:\d+)?\/?$)/.test(s) ? s.replace(/\/+$/, '') : RR.DEFAULT_SERVER;
}
// iOS only lets an <audio> element play after it has played once inside a
// user gesture; the Join/Create click is that gesture. A few ms of silence.
function roomUnlockAudio() {
  if (!audioEl) return;
  try {
    const n = 441, buf = new ArrayBuffer(44 + n * 2), v = new DataView(buf);
    const str = (o, t) => { for (let i = 0; i < t.length; i++) v.setUint8(o + i, t.charCodeAt(i)); };
    str(0, 'RIFF'); v.setUint32(4, 36 + n * 2, true); str(8, 'WAVEfmt ');
    v.setUint32(16, 16, true); v.setUint16(20, 1, true); v.setUint16(22, 1, true);
    v.setUint32(24, 44100, true); v.setUint32(28, 88200, true); v.setUint16(32, 2, true); v.setUint16(34, 16, true);
    str(36, 'data'); v.setUint32(40, n * 2, true);
    const url = URL.createObjectURL(new Blob([buf], { type: 'audio/wav' }));
    audioEl.src = url;
    const p = audioEl.play();
    const after = () => { try { audioEl.pause(); } catch (e) {} audioEl.removeAttribute('src'); URL.revokeObjectURL(url); };
    if (p && p.then) p.then(after, after); else after();
  } catch (e) {}
}

function initRooms() {
  renderRoomPanel();
  const r = RR.normRoom(new URLSearchParams(location.search).get('room'));
  if (!r) return;
  let name = '';
  try { name = localStorage.getItem(ROOM_NAME) || ''; } catch (e) {}
  // A room link joins straight away under the name used last time; with
  // no name yet, the Multiplayer menu opens with the room filled in.
  if (name) {
    roomEnter({ room: r, name, server: roomServerParam() });
    // iOS lets audio play only after a gesture: the first tap unlocks it.
    window.addEventListener('pointerdown', roomUnlockAudio, { once: true });
  } else if (POPS.room) setTimeout(() => togglePop('room', $('pill-room')), 0);
}

/* ---------- boot ---------- */
wireUp();
initRooms();
$('qtext').innerHTML = '<div class="empty">Loading the question catalog&hellip;</div>';
Promise.all([qdataFetch('catalog.json'), qdataFetch('topics.json')]).then(([cat, top]) => {
  CAT = cat;
  TOPICS = top.topics;
  // Deduped answerline keys for the drill scheduler; normAns is idempotent,
  // so re-normalizing the published (already-normalized) values is a no-op
  // safety net that keeps the JS normalizer authoritative vs LOG entries.
  AKEYS = (CAT.answerline_values || []).map(normAns);
  ID2SLUG = new Map();
  for (const slug in TOPICS) for (const id of (TOPICS[slug].tossups || [])) ID2SLUG.set(id, slug);
  ID2ROW = new Map();
  for (let r = 0; r < CAT.tossups.id.length; r++) ID2ROW.set(CAT.tossups.id[r], r);
  loadPrefs();       // restore reading settings + scope from a prior session
  syncControls();
  // If read-aloud was left on, load the audio manifest before building the
  // queue so the audio restriction applies from the first render.
  const ready = (settings.voice ? loadAudioIndex().catch(() => { settings.voice = false; if ($('voice')) $('voice').checked = false; $('voicerow').style.display = 'none'; }) : Promise.resolve());
  ready.then(() => {
    renderFilters();
    rebuildQueue();
    if (!room) {
      $('qtext').innerHTML = '<div class="empty">' + queueSize().toLocaleString()
        + ' questions in scope. Press <b>Start</b> (or tap here).</div>';
      phase = 'idle';
    }
    updateButtons();
    if (room && room.snap) { const s = room.snap; room.snap = null; roomApply(s); }
  });
}).catch(err => {
  $('qtext').innerHTML = qdataErrorHtml(err);
});
})();
