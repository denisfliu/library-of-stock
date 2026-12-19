"""Regenerate tests/db_pages/fixture/ — a tiny index built by the REAL
lib/mirror/db_index.py over a synthetic mirror, plus Python's words /
answer keys / shard numbers for tricky strings. run_tests.js checks the
browser engine (lib/js/db_engine.js) against both.

    python tests/db_pages/make_fixture.py
"""
import json
import shutil
import sys
import tempfile
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT))
from lib.mirror import db_index  # noqa: E402
from qbmirror import db as mirror_db  # noqa: E402

OUT = Path(__file__).resolve().parent / "fixture"
SHARDS = 8

TOSSUPS = [
    ("This composer of the Eroica wrote nine symphonies. For 10 points, name this composer of (*) Fidelio.",
     "Ludwig van Beethoven [accept Beethoven]"),
    ("Tchai·kov·sky's Pathétique ends quietly; Dvořák's “New World” symphony quotes a spiritual.",
     "symphonies (prompt on music)"),
    ("Name this man who wrote “The Trial” — Kafka. The trial of Josef K. never ends.",
     "Franz Kafka"),
    ("In ΟΔΥΣΣΕΥΣ, the hero returns home. This epic poem opens “Sing to me of the man.”",
     "The Odyssey"),
    ("The Kelvin scale and İstanbul's ſtreets; Łódź is a city, and Søren Kierkegaard wrote here.",
     "Kierkegaard"),
    ("New York New York, a song. York is old; new is new.", "New York"),
    ("", "Ludwig van Beethoven"),
]
BONUSES = [
    ("Answer the following about Beethoven.",
     ["This symphony is called the Eroica.", "This opera, Fidelio, has a dungeon scene."],
     ["Symphony No. 3 [accept Eroica]", "Fidelio"]),
    ("Kafka wrote about trials.",
     ["The trial of this man begins on his birthday.", "This other novel is The Castle"],
     ["Josef K.", "The Castle (prompt on Castle)"]),
    ("This man is the new York mayor",
     ["York new", "new"], ["New York", "Ludwig van Beethoven"]),
]
STRINGS = [
    "Pathétique — “Dvořák” ‘quotes’ … ok", "Tchai·kov·sky", "ΟΔΥΣΣΕΥΣ ς", "İstanbul Kelvin ſtreet Łódź Søren",
    "fi ligature: ﬁve, ½ and ² and Ⅻ", "tab\there_under_score", "日本語のテキスト", "naïve café 1990s",
    "Ὀδυσσεύς", "Straße STRASSE", "x̧ combining ̈ marks", "emoji 🎵 notes",
]


def main():
    tmp = Path(tempfile.mkdtemp())
    conn = mirror_db.open_db(tmp / "m.sqlite", create=True)
    s = {"_id": "s1", "name": "2025 Test", "year": 2025, "difficulty": 7, "standard": True}
    pk = {"_id": "p1", "number": 1, "name": "1"}
    tossups, bonuses = [], []
    for i, (q, a) in enumerate(TOSSUPS):
        tossups.append({"_id": f"t{i}", "set": s, "packet": pk, "number": i + 1,
                        "question_sanitized": q, "question": q,
                        "answer_sanitized": a, "answer": a})
    for i, (lead, parts, answers) in enumerate(BONUSES):
        bonuses.append({"_id": f"b{i}", "set": s, "packet": pk, "number": i + 1,
                        "leadin": lead, "leadin_sanitized": lead,
                        "parts": parts, "parts_sanitized": parts,
                        "answers": answers, "answers_sanitized": answers})
    with conn:
        mirror_db.upsert_rows(conn, "tossups", [mirror_db.flatten_tossup(t) for t in tossups])
        mirror_db.upsert_rows(conn, "bonuses", [mirror_db.flatten_bonus(b) for b in bonuses])
    files = db_index.build_index(conn, [t["_id"] for t in tossups],
                                 [b["_id"] for b in bonuses], shards=SHARDS)
    conn.close()
    shutil.rmtree(tmp)

    if OUT.exists():
        shutil.rmtree(OUT)
    for rel, data in files.items():
        (OUT / rel).parent.mkdir(parents=True, exist_ok=True)
        (OUT / rel).write_bytes(data)
    texts = {"tossups": TOSSUPS, "bonuses": BONUSES}
    strings = [{"text": t, "words": db_index.words(t), "key": db_index.answer_key(t),
                "shards": [db_index.shard_of(w) for w in db_index.words(t)]}
               for t in STRINGS + [x for pair in TOSSUPS for x in pair]]
    (OUT / "texts.json").write_text(json.dumps({"docs": texts, "strings": strings},
                                               ensure_ascii=False, indent=1), encoding="utf-8")
    print(f"fixture: {len(files)} index files, {len(strings)} strings -> {OUT}")


if __name__ == "__main__":
    main()
