"""db_index.py — the static search index and frequency lists behind the
database pages (db/, lib/js/db.js). Staged by publish.py next to the
catalog, so both describe the same rows.

There is no server: the browser answers a search from these files. A
query word maps to one index shard, so a search fetches one small file per
distinct word, then filters, sorts and counts with the catalog.

  dbindex/meta.json     shard count, row counts (must equal the catalog's),
                        power-mark bitset over catalog tossup rows
  dbindex/sNNNN.bin     word -> postings, for words hashing to shard NNNN
  dbindex/wNNNN.bin     one very common word ("the", "this"), in the same
                        layout — listed in meta.big so rare words that hash
                        alongside it don't download its postings
  dbfreq/<kind>/<slug>.json   frequency-list rows for one category,
                        subcategory or alternate subcategory

Words. fold() is qbreader's unformatString applied per character (accents
stripped, typographic punctuation normalized, interpuncts dropped) plus
lowercasing; words are the runs of letters and digits that remain. A
search matches whole words, so "Beeth" doesn't find "Beethoven"; phrases
match consecutive words within one field. lib/js/db_engine.js repeats
these rules exactly, and tests/db_pages checks both against the same text.

Postings. Documents are catalog row indexes (tossups and bonuses
separately). Each word has four lists — tossup question, tossup answer,
bonus question (leadin + parts), bonus answers — of (doc delta, position
count, position deltas) varints. Bonus parts sit 4096 positions apart so a
phrase never spans two parts. Exact-answer keys are words too: "=" + the
words of an answer before its first "[" or "(", with no positions.

Shard layout: b"QBX1", varint word count, then per word (sorted): varint
byte length, UTF-8 word, and per list varint doc count + varint byte
length; then every list's bytes in the same order.
"""
import base64
import json
import re
import unicodedata

from qbmirror import query as mirror_query

SHARDS = 1024
PART_GAP = 4096          # position offset between bonus parts
MAGIC = b"QBX1"
BIG_WORD_BYTES = 64_000  # postings above this get a file of their own
LISTS = ("tossup_question", "tossup_answer", "bonus_question", "bonus_answer")

_MARKS = re.compile("[̀-ͯ]")
_WORD = re.compile(r"[^\W_]+")
_FOLD_CACHE: dict[str, str] = {}


def _fold_char(c: str) -> str:
    out = _FOLD_CACHE.get(c)
    if out is not None:
        return out
    parts = []
    for ch in _MARKS.sub("", unicodedata.normalize("NFD", c)):
        if "‐" <= ch <= "―":
            parts.append("-")
        elif "‘" <= ch <= "‛" or "′" <= ch <= "‷":
            parts.append("'")
        elif "“" <= ch <= "‟":
            parts.append('"')
        elif ch == "…":
            parts.append("...")
        elif ch in "·⋅‧":
            pass
        else:
            low = ch.lower()
            low = low.replace("ł", "l").replace("ø", "o").replace("ς", "σ")
            parts.append(low)
    out = "".join(parts)
    _FOLD_CACHE[c] = out
    return out


def fold(text: str) -> str:
    if text.isascii():
        return text.lower()
    return "".join(map(_fold_char, text))


def words(text: str | None) -> list[str]:
    return _WORD.findall(fold(text)) if text else []


def answer_key(answer_sanitized: str | None) -> str | None:
    """Exact-answer key: the words before the first "[" or "(" (qbreader's
    exactAnswer regex allows only a bracketed clause after the answer)."""
    if not answer_sanitized:
        return None
    main = re.split(r"[\[(]", answer_sanitized, maxsplit=1)[0]
    ws = words(main)
    return "=" + " ".join(ws) if ws else None


def shard_of(word: str, shards: int = SHARDS) -> int:
    h = 0x811C9DC5
    for b in word.encode("utf-8"):
        h = ((h ^ b) * 0x01000193) & 0xFFFFFFFF
    return h % shards


def _varint(out: bytearray, n: int) -> None:
    while n >= 0x80:
        out.append((n & 0x7F) | 0x80)
        n >>= 7
    out.append(n)


class _Postings:
    """Per word: four varint buffers, written doc by doc in row order."""

    def __init__(self):
        self.words: dict[str, list] = {}

    def add(self, word: str, lst: int, doc: int, positions: list[int]):
        entry = self.words.get(word)
        if entry is None:
            entry = [bytearray(), bytearray(), bytearray(), bytearray(),
                     [-1, -1, -1, -1], [0, 0, 0, 0]]
            self.words[word] = entry
        buf, last, count = entry[lst], entry[4], entry[5]
        if last[lst] == doc:            # same doc again (another bonus part)
            raise ValueError("add() must get each doc's positions at once")
        _varint(buf, doc - last[lst] if last[lst] >= 0 else doc)
        _varint(buf, len(positions))
        prev = 0
        for p in positions:
            _varint(buf, p - prev)
            prev = p
        last[lst] = doc
        count[lst] += 1


def _field(post: _Postings, lst: int, doc: int, segments: list[list[str]]):
    """Index one field of one doc; segments are word lists placed
    PART_GAP apart (one per bonus part; a tossup field is one segment)."""
    where: dict[str, list[int]] = {}
    for i, seg in enumerate(segments):
        base = i * PART_GAP
        for j, w in enumerate(seg):
            where.setdefault(w, []).append(base + j)
    for w, positions in where.items():
        post.add(w, lst, doc, positions)


def _keys(post: _Postings, lst: int, doc: int, answers: list[str | None]):
    for key in {k for k in map(answer_key, answers) if k}:
        post.add(key, lst, doc, [])


def build_index(conn, tossup_ids: list[str], bonus_ids: list[str],
                shards: int = SHARDS) -> dict:
    """Index every question, docs numbered by catalog row. Returns
    {path: bytes} for dbindex/. (Tests pass a small shard count.)"""
    post = _Postings()
    power = bytearray((len(tossup_ids) + 7) // 8)

    rows = {r["id"]: r for r in conn.execute(
        "SELECT id, question_sanitized, answer_sanitized FROM tossups")}
    for doc, qid in enumerate(tossup_ids):
        r = rows[qid]
        q, a = r["question_sanitized"] or "", r["answer_sanitized"] or ""
        if "(*)" in q:
            power[doc >> 3] |= 1 << (doc & 7)
        _field(post, 0, doc, [words(q)])
        _field(post, 1, doc, [words(a)])
        _keys(post, 0, doc, [a])
    del rows

    rows = {r["id"]: r for r in conn.execute(
        "SELECT id, leadin_sanitized, parts_sanitized, answers_sanitized "
        "FROM bonuses")}
    for doc, qid in enumerate(bonus_ids):
        r = rows[qid]
        parts = json.loads(r["parts_sanitized"] or "[]")
        answers = json.loads(r["answers_sanitized"] or "[]")
        _field(post, 2, doc, [words(r["leadin_sanitized"])]
               + [words(p) for p in parts])
        _field(post, 3, doc, [words(a) for a in answers])
        _keys(post, 2, doc, answers)
    del rows

    by_shard: dict[int, list[str]] = {}
    big = sorted(w for w, e in post.words.items()
                 if sum(len(e[k]) for k in range(4)) > BIG_WORD_BYTES)
    big_set = set(big)
    for w in post.words:
        if w not in big_set:
            by_shard.setdefault(shard_of(w, shards), []).append(w)

    def pack(ws):
        head, body = bytearray(MAGIC), bytearray()
        _varint(head, len(ws))
        for w in ws:
            entry = post.words[w]
            wb = w.encode("utf-8")
            _varint(head, len(wb))
            head += wb
            for k in range(4):
                _varint(head, entry[5][k])
                _varint(head, len(entry[k]))
                body += entry[k]
        return bytes(head + body)

    files = {f"dbindex/s{s:04d}.bin": pack(sorted(by_shard.get(s, [])))
             for s in range(shards)}
    for i, w in enumerate(big):
        files[f"dbindex/w{i:04d}.bin"] = pack([w])

    meta = {"version": 1, "shards": shards, "part_gap": PART_GAP,
            "tossups": len(tossup_ids), "bonuses": len(bonus_ids),
            "words": len(post.words),
            "big": {w: i for i, w in enumerate(big)},
            "power": base64.b64encode(bytes(power)).decode("ascii")}
    files["dbindex/meta.json"] = json.dumps(meta, separators=(",", ":")).encode()
    return files


# --- frequency lists (qbreader get-frequency-list, filtered client-side) ---

def freq_slug(name: str) -> str:
    return name.lower().replace(" ", "-")


def build_frequency(conn, tossup_ids: list[str], bonus_ids: list[str],
                    set_year: dict[str, int]) -> dict:
    """One file per category, subcategory and alternate subcategory:
    {answers: [display, ...] sorted by normalized key, a/d/y/b: per-answer
    row columns (answer index, difficulty, set year, 1 = bonus part)}.
    The page filters rows and counts, ties broken by normalized key, as
    qbreader's merge does."""
    lists: dict[tuple[str, str], list[tuple]] = {}

    def add(kind, name, row):
        if name:
            lists.setdefault((kind, name), []).append(row)

    def walk(table, ids, answers_of):
        cols = ("category, subcategory, alternate_subcategory, difficulty, "
                "set_name, ")
        rows = {r["id"]: r for r in conn.execute(
            f"SELECT id, {cols}{answers_of[0]} AS ans FROM {table}")}
        for qid in ids:
            r = rows[qid]
            for ans in answers_of[1](r["ans"]):
                norm = mirror_query._normalize_freq_answer(ans)
                if norm is None:
                    continue
                row = (norm, r["difficulty"], set_year.get(r["set_name"]),
                       1 if table == "bonuses" else 0)
                add("category", r["category"], row)
                add("subcategory", r["subcategory"], row)
                add("alternate", r["alternate_subcategory"], row)

    walk("tossups", tossup_ids, ("answer_sanitized", lambda a: [a]))
    walk("bonuses", bonus_ids,
         ("answers_sanitized", lambda a: json.loads(a or "[]")))

    valid = {"category": set(mirror_query.CATEGORIES),
             "subcategory": set(mirror_query.SUBCATEGORIES),
             "alternate": set(mirror_query.ALTERNATE_SUBCATEGORIES)}
    files = {}
    for (kind, name), rows in lists.items():
        if name not in valid[kind]:
            continue                       # off-taxonomy values: no page
        display: dict[str, str] = {}
        for (answer, key), *_ in rows:
            display.setdefault(key, answer)  # first seen, like qbreader
        keys = sorted(display)
        index = {k: i for i, k in enumerate(keys)}
        data = {"name": name, "answers": [display[k] for k in keys],
                "a": [index[r[0][1]] for r in rows],
                "d": [r[1] for r in rows],
                "y": [r[2] for r in rows],
                "b": [r[3] for r in rows]}
        files[f"dbfreq/{kind}/{freq_slug(name)}.json"] = json.dumps(
            data, ensure_ascii=False, separators=(",", ":")).encode("utf-8")
    return files
