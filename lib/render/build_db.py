"""build_db.py — Generate the database pages under db/ (qbreader's
Database section, rebuilt on our mirror).

Same pages and URLs as qbreader.org/db, so a qbreader link maps over by
swapping the host:

    db/                              search (qbreader /db)
    db/set-list/                     every set
    db/set/?_id=                     a set's packets
    db/packet/?_id=                  a whole packet
    db/tossup/?_id=, db/bonus/?_id=  one question
    db/frequency-list/               category index
    db/frequency-list/subcategory/?american-literature[&alternate=true|&category=true]

Every page is a static shell; lib/js/db.js renders it from the R2 data
plane (catalog, set shards, and the search index + frequency lists that
lib/mirror/db_index.py stages with each publish), matching words with
lib/js/db_engine.js. No server. Built by build.py with the rest of the
site (db/ is generated, like reader.html). To try a local publish before
uploading it, serve mirror/publish/ with CORS and set
localStorage['qbdb-data'] to its URL.

Colours come from theme.theme_vars_css() (light + dark, qbsuite look); the
category picker is the reader's qbreader modal, minus its Group column.

Usage:
    python lib/render/build_db.py
"""
import json
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent.parent.parent))
from lib.common import ROOT
from lib.render.theme import (FONT_STACK, cache_buster, layout_switch_script,
                              site_nav, site_nav_css, theme_vars_css)
from qbmirror import query as mirror_query

DB_DIR = ROOT / "db"

# path under db/ -> (view, <title> suffix)
PAGES = {
    "": ("search", "Database"),
    "set-list": ("set-list", "Sets"),
    "set": ("set", "Set"),
    "packet": ("packet", "Packet"),
    "tossup": ("tossup", "Tossup"),
    "bonus": ("bonus", "Bonus"),
    "frequency-list": ("frequency-list", "Frequency lists"),
    "frequency-list/subcategory": ("frequency", "Frequency list"),
}


def taxonomy_json() -> str:
    """qbreader's taxonomy in canonical order (qbmirror.query's tables)."""
    return json.dumps({
        "subs": mirror_query.CATEGORY_TO_SUBCATEGORY,
        "alts": mirror_query.CATEGORY_TO_ALTERNATE_SUBCATEGORIES,
    }, ensure_ascii=False)


CSS = """
:root {
  --bg: var(--c-bg); --raised: var(--c-raised); --inset: var(--c-input); --border: var(--c-border);
  --text: var(--c-text); --bright: var(--c-bright); --muted: var(--c-muted); --faint: var(--c-faint);
  --link: var(--c-link); --line2: var(--c-line2); --hover: var(--c-hover);
  --sans: %(font)s;
}
* { margin: 0; padding: 0; box-sizing: border-box; }
html { background: var(--bg); }
body { font-family: var(--sans); background: var(--bg); color: var(--text); font-size: 15px; line-height: 1.55;
  -webkit-font-smoothing: antialiased; max-width: 1140px; margin: 0 auto; padding: 1.5rem 1.5rem 4rem; }
a { color: var(--link); text-decoration: none; }
a:hover { text-decoration: underline; }
button, input, select { font-family: var(--sans); font-size: 14px; color: var(--text); }
button { cursor: pointer; }
%(site_nav)s
.dbnav { display: flex; gap: 1.1rem; font-size: 14px; margin: -0.6rem 0 1.2rem; }
.dbnav a { color: var(--muted); }
.dbnav a.here { color: var(--text); font-weight: 600; }
.hidden { display: none !important; }

/* form controls */
.inp, .sel { height: 36px; padding: 0 .65rem; background: var(--inset); border: 1px solid var(--border); border-radius: 6px; width: 100%%; min-width: 0; }
.inp:focus, .sel:focus { outline: 2px solid var(--link); outline-offset: -1px; }
.btn { height: 36px; padding: 0 1rem; border: 1px solid var(--border); background: var(--raised); border-radius: 6px; white-space: nowrap; }
.btn:hover { border-color: var(--link); }
.btn.primary { background: var(--link); border-color: var(--link); color: var(--bg); font-weight: 600; }
.qrow { display: flex; gap: .5rem; margin-bottom: .55rem; }
.qrow .inp { flex: 1; }
.qwarn { display: flex; align-items: center; gap: .5rem; margin-bottom: .55rem; padding: .45rem .7rem; font-size: 14px;
  color: var(--text); border: 1px solid color-mix(in srgb, var(--c-warn) 45%%, transparent);
  background: color-mix(in srgb, var(--c-warn) 10%%, transparent); border-radius: 6px; }
.qwarn svg { flex: none; color: var(--c-warn); }
.qwarn b { color: var(--c-warn); }
.frow { display: grid; gap: .55rem; margin-bottom: .55rem; grid-template-columns: repeat(4, minmax(0, 1fr)); }
.frow .span2 { grid-column: span 2; display: flex; gap: .5rem; }
.frow .span2 .inp { flex: 1; }
html[data-layout="mobile"] .frow { grid-template-columns: repeat(2, minmax(0, 1fr)); }
.opts { display: flex; flex-wrap: wrap; align-items: flex-start; gap: .3rem 1rem; margin: .4rem 0 1.2rem; }
.switches { display: flex; flex-direction: column; gap: .2rem; }
.sw { display: inline-flex; align-items: center; gap: .5rem; font-size: 14px; cursor: pointer; }
.sw input { appearance: none; width: 30px; height: 17px; border-radius: 9px; background: var(--border); position: relative; cursor: pointer; flex: none; transition: background .15s; }
.sw input::after { content: ""; position: absolute; top: 2px; left: 2px; width: 13px; height: 13px; border-radius: 50%%; background: #fff; transition: left .15s; }
.sw input:checked { background: var(--link); }
.sw input:checked::after { left: 15px; }
.sw input:disabled { opacity: .45; cursor: default; }
.sw input:disabled + span { color: var(--faint); }
.dl { margin-left: auto; font-size: 14px; }
.dl b { font-weight: 600; }
.dl button, .linkbtn { background: none; border: 0; color: var(--link); padding: 0; margin-left: .55rem; }
.dl button:hover, .linkbtn:hover { text-decoration: underline; }

/* difficulty dropdown */
.dd { position: relative; }
.dd > .btn { width: 100%%; text-align: left; background: var(--inset); overflow: hidden; text-overflow: ellipsis; }
.dd > .btn::after { content: "\\25BE"; float: right; color: var(--muted); }
.ddmenu { position: absolute; z-index: 40; top: calc(100%% + 4px); left: 0; min-width: 100%%; background: var(--bg);
  border: 1px solid var(--border); border-radius: 6px; padding: .3rem 0; box-shadow: 0 6px 20px rgba(0,0,0,.15); }
.ddmenu label { display: flex; gap: .5rem; align-items: center; padding: .2rem .8rem; white-space: nowrap; font-size: 14px; cursor: pointer; }
.ddmenu label:hover { background: var(--hover); }

/* results */
.rhead { text-align: center; font-size: 1.35rem; font-weight: 600; color: var(--bright); margin: 1.4rem 0 .5rem; scroll-margin-top: 1rem; }
.rmeta { display: flex; justify-content: space-between; gap: 1rem; color: var(--muted); font-size: 14px; margin-bottom: .6rem; }
.rmeta a { white-space: nowrap; }
.none { color: var(--muted); font-size: 14px; }
.spin { width: 28px; height: 28px; margin: 1rem auto; border: 3px solid var(--border); border-top-color: var(--link); border-radius: 50%%; animation: spin .8s linear infinite; }
@keyframes spin { to { transform: rotate(360deg); } }
.card { border: 1px solid var(--border); border-radius: 8px; margin: .55rem 0; background: var(--bg); overflow: hidden; }
.chd { display: flex; justify-content: space-between; gap: .8rem; padding: .5rem .85rem; background: var(--raised); border-bottom: 1px solid var(--border); font-size: 14px; }
.chd b { font-weight: 600; cursor: pointer; }
.chd .right { white-space: nowrap; }
.card.closed .chd { border-bottom: 0; }
.card.closed .cbody, .card.closed .cfoot { display: none; }
.cbody { padding: .8rem .95rem; }
.cbody hr { border: 0; border-top: 1px solid var(--border); margin: .75rem 0; }
.cbody p { margin: 0 0 .2rem; }
.cfoot { display: flex; justify-content: space-between; gap: 1rem; padding: .4rem .85rem; border-top: 1px solid var(--border); font-size: 13px; color: var(--muted); }
.nofoot .cfoot { display: none; }
.text-highlight { background: var(--c-hl); border-radius: 2px; }
.pg { display: flex; justify-content: center; flex-wrap: wrap; margin: 1rem 0 0; }
.pg button { min-width: 38px; height: 36px; border: 1px solid var(--border); background: var(--bg); color: var(--link); margin-left: -1px; padding: 0 .55rem; }
.pg button:first-child { border-radius: 6px 0 0 6px; }
.pg button:last-child { border-radius: 0 6px 6px 0; }
.pg button.on { background: var(--link); border-color: var(--link); color: var(--bg); position: relative; }
.toast { position: fixed; bottom: 1.2rem; left: 50%%; transform: translateX(-50%%); background: var(--bright); color: var(--bg);
  padding: .45rem .9rem; border-radius: 6px; font-size: 14px; z-index: 99; }

/* tables + question pages */
.bar { display: flex; justify-content: space-between; gap: 1rem; margin-bottom: 1rem; flex-wrap: wrap; }
table.t { border-collapse: collapse; font-size: 14px; }
.twrap { overflow-x: auto; max-width: 100%%; }
table.t th, table.t td { text-align: left; padding: .42rem .9rem; border-bottom: 1px solid var(--line2); }
table.t th { font-weight: 600; border-bottom: 2px solid var(--border); white-space: nowrap; }
table.t th.sort { cursor: pointer; }
table.t td a { white-space: nowrap; }
table.t th .ind { color: var(--muted); }
table.t tbody tr:hover { background: var(--hover); }
table.t td.n, table.t th.n { text-align: right; font-variant-numeric: tabular-nums; }
.q { margin-bottom: .6rem; }
.qsep { border: 0; border-top: 1px solid var(--border); margin: .9rem 0; }
.tag { color: var(--muted); }
.meta { font-size: 14px; line-height: 1.75; }
.meta b { font-weight: 600; }
.fcats h2 { font-size: 1.05rem; font-weight: 600; margin: 1.1rem 0 .45rem; }
.fcats h2:first-child { margin-top: 0; }
.fcats ul { list-style: none; display: flex; flex-wrap: wrap; gap: .4rem; margin-bottom: .4rem; }
.fcats li a { display: block; padding: .3rem .7rem; border: 1px solid var(--border); border-radius: 6px; font-size: 14px; }
.fcats li a:hover { background: var(--hover); text-decoration: none; }
.fcats hr { border: 0; border-top: 1px solid var(--line2); margin: .9rem 0 0; }
.fform { display: grid; gap: .55rem; grid-template-columns: repeat(5, minmax(0, 1fr)); margin-bottom: 1rem; }
html[data-layout="mobile"] .fform { grid-template-columns: repeat(2, minmax(0, 1fr)); }
.fans { cursor: pointer; color: var(--text); }
.fans:hover { color: var(--link); }
.err { color: var(--c-bad); font-size: 14px; margin: .6rem 0; }

/* category picker: the reader's qbreader modal, without the Group column */
.cmodal { position: fixed; inset: 0; z-index: 95; background: rgba(0,0,0,.55); overflow-y: auto;
  padding: 1.75rem max(16px, env(safe-area-inset-right, 0px)) 1.75rem max(16px, env(safe-area-inset-left, 0px)); }
.cbox { max-width: 860px; margin: 0 auto; background: var(--bg); border: 1px solid var(--border); border-radius: 8px; }
.chead { display: flex; flex-wrap: wrap; align-items: center; gap: .6rem; padding: .8rem 1rem; border-bottom: 1px solid var(--border); }
.chead h2 { font-size: 17px; font-weight: 600; color: var(--bright); }
.chead .tog { font-size: 13px; background: var(--link); color: var(--bg); border: 0; border-radius: 6px; padding: .25rem .65rem; }
.chead .x { font-size: 22px; line-height: 1; background: none; border: 0; color: var(--muted); padding: 0 .2rem; margin-left: auto; }
.ccols { display: grid; grid-template-columns: repeat(3, minmax(0, 1fr)); gap: 1rem; padding: 1rem; }
.ccols h3 { text-align: center; font-size: 15px; font-weight: 600; margin: 0 0 .4rem; color: var(--bright); }
.chint { text-align: center; color: var(--muted); font-size: 13px; padding: .3rem 0; }
.cb { display: block; width: 100%%; margin: .25rem 0; padding: .3rem .5rem; font-size: 13.5px; text-align: center;
  background: transparent; border: 1px solid var(--k); color: var(--k); border-radius: 0; }
.cb[aria-pressed="true"] { background: var(--k); color: #fff; }
.k-lit { --k: #4f7cac; } .k-hist { --k: #00a67c; } .k-sci { --k: #d9483b; } .k-arts { --k: #e8740c; } .k-other { --k: #7d858e; }
.cb:focus-visible, .chead button:focus-visible { outline: 2px solid var(--link); outline-offset: 2px; }
html[data-layout="mobile"] .ccols { grid-template-columns: minmax(0, 1fr); }
html[data-layout="mobile"] .cmodal { padding: 0; }
html[data-layout="mobile"] .cbox { border-radius: 0; min-height: 100%%; }
html[data-layout="mobile"] body { padding: 1rem 16px 3rem; }
"""


def page_html(sub: str, view: str, title: str) -> str:
    depth = (sub.count("/") + 1 if sub else 0) + 1   # db/ itself is one level
    root = "../" * depth
    db = root + "db/"
    here = {"search": "search", "set-list": "sets", "set": "sets", "packet": "sets",
            "tossup": "sets", "bonus": "sets", "frequency-list": "freq",
            "frequency": "freq"}[view]

    def tab(key, href, label):
        cls = ' class="here"' if key == here else ''
        return f'<a{cls} href="{href}">{label}</a>'

    js = "".join(
        f'<script src="{root}lib/js/{name}?v={cache_buster(ROOT / "lib" / "js" / name)}"></script>\n'
        for name in ("qdata.js", "db_engine.js", "db.js"))
    return f"""<!DOCTYPE html>
<html lang="en" data-layout="desktop">
<head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
{layout_switch_script()}
<title>Library of Stock — {title}</title>
<style>
{theme_vars_css()}{CSS % {"font": FONT_STACK, "site_nav": site_nav_css()}}</style>
</head>
<body data-view="{view}" data-root="{root}">
{site_nav(root, 'db')}
<nav class="dbnav">{tab("search", db, "Search")}{tab("sets", db + "set-list/", "Sets")}{tab("freq", db + "frequency-list/", "Frequency lists")}</nav>
<main id="app"></main>
<script>window.QB_TAXONOMY = {taxonomy_json()};</script>
{js}</body>
</html>
"""


def build() -> None:
    for sub, (view, title) in PAGES.items():
        out = DB_DIR / sub / "index.html" if sub else DB_DIR / "index.html"
        out.parent.mkdir(parents=True, exist_ok=True)
        html = page_html(sub, view, title)
        if not out.exists() or out.read_text(encoding="utf-8") != html:
            out.write_text(html, encoding="utf-8")
    print(f"db: {len(PAGES)} pages in {DB_DIR.relative_to(ROOT)}/")


if __name__ == "__main__":
    build()
