# Stock Guide Project

Quizbowl study guide generator. Fetches clues from qbreader, analyzes them, generates Anki-style cards, and renders HTML study pages.

## Orientation (read this before exploring)

- **Adding new sets/content**: `docs/adding_content.md` is the canonical, ordered runbook for ingesting new sets through every downstream system (mirror sync → audio → overviews/metadata → crossref → embeddings/search → R2 publish → build/deploy), with the runtime-vs-redeploy distinction and hard ordering constraints. **It is the single source of truth for that procedure — if you change a pipeline step, script, or ordering, update that doc in the same commit.**
- `output/{slug}/analysis.json` is the **source of truth** for every topic. All HTML is generated from it — **never read or edit generated `.html` files** (there are ~2,500 of them); edit the JSON or the renderer, then run `./build.sh`.
- Renderers: `lib/render/render.py` (stock.html), `lib/render/render_cards.py` (cards.html), `lib/render/render_questions.py` (questions.html), `lib/build_index.py` (index.html). Each is a Python file emitting one big HTML template.
- Pipeline: `lib/pipeline/fetch.py` (reads the local qbreader mirror) → `lib/pipeline/parse.py` (clue extraction) → `lib/run.py` (CLI wrapper producing `clues.txt`).
- **Pipeline v2** (Oct 2026; first pages: Béla Bartók, Carolee Schneemann): `lib/pipeline/gather.py` (one-shot answerline + mention corpus → `digest.txt` + `clusters.json` with cluster ids and tossup sentence positions) → `/analyze` agent (clue entries cite cluster ids in `src`) → `lib/pipeline/finalize.py` (computes frequency/tendency/examples/`placement`, coverage + card checks, writes `evidence.txt`) → `/guide-check` fresh-context agent (faithfulness + identifiability; big guides shard and merge via `lib/pipeline/apply_checks.py`). `clusters.json` is committed: the cluster ids in `analysis.json` resolve only against it.
- **qbreader mirror** (`mirror/qbreader.sqlite`, gitignored, ~860 MB): the ENTIRE qbreader database, local. Since July 2026 the importer/sync/query engine is the **extracted `qb-mirror` package** (github.com/qbsuite/qb-mirror, dev checkout at `../qb-mirror`, editable-installed; `lib/common.py` sets `QBMIRROR_DB`/`QBMIRROR_CACHE`). All fetch.py queries run against it offline — the live API is used only by `qbmirror sync` to pull newly added sets; seed/re-seed via `qbmirror import-backup`. Sets qbreader lacks (quizbowlpackets.com) are parsed with qbreader/packet-parser and added via `qbmirror import-packets` (source packets kept in `mirror/raw/packets/`); sync replaces them with qbreader's copy later, recording old→new ids in `id_remap` (runbook: `docs/adding_content.md`). Site-side only `lib/mirror/publish.py` (R2 export) remains. Design + freshness model: `docs/mirror.md`.
- Queues: `lib/queues/topic_queue.py` (global first/second-pass queues), `lib/queues/batch_worker.py` (per-batch claim/complete). State lives in `queue/*.json`.
- Cross-refs: `lib/crossref/crossref.py` rebuilds `output/topic_index.json`; `lib/crossref/relink.py` re-derives mechanical links for ALL topics (tiered `lib/crossref/linker.py`; ambiguous surfaces queue in `dev/crossref_candidates.json`); the `/crossref` skill only ADJUDICATES those into `output/crossref_overrides.json`; `lib/crossref/infer.py` builds question-text co-mention `related.json` (the Related strip). Refs carry `source` provenance. Methodology: `docs/crossref.md`.
- Agent workflows are skills in `.claude/skills/<name>/SKILL.md`: `/batch`, `/first-pass`, `/second-pass`, `/analyze` + `/guide-check` (pipeline v2), `/cards`, `/crossref`, plus category supplements (`/literature`, `/vfa`, `/afa`, `/philosophy`, `/science`). These are the single source of truth for agent instructions.
- `lib/common.py` provides `ROOT`/`OUTPUT_DIR`/`QUEUE_DIR`/`CATEGORIES_DIR`/`SETS_DIR`/`OVERRIDES_FILE`, UTF-8 stdio, and `file_lock`. Every entry script imports it — new scripts should too.
- **Unit overview pages** (`output/_categories/{unit}/`, one per `lib/units.py` unit): agent-authored `sections.txt` + `intro.txt` are assembled into `overview.json` by `lib/sweep/author.py` (scaffold/assemble; format documented in its docstring — `> ` blurbs, `- ` nesting, `=` variant merge, `->` canonical topic). `lib/sweep/capture_questions.py` captures the unit's full question set → per-entry expandable question panels; `soundbites.json` (curated via `lib/audio/soundbites.py`, Wikimedia Commons recordings) powers ♪ audio players. Rendered by `lib/render/build_overviews.py`. Notes style: 10-20 words, relations + key works, no editorializing; consult questions.json for ambiguous/common-link answerlines.
- **Sweep sets** (`output/_sets/{set_slug}/`): `lib/sweep/build_set.py "2022 ACF Winter"` fetches a whole tournament, matches every tossup/bonus-part answerline via `lib/sweep/matcher.py` (override → exact → alias tiers, category-gated; overrides in `output/answerline_overrides.json`, keys from `lib/sweep/answerlines.normalize`), writes `set.json` + reviewable `report.json`, renders interactive `sweep.html`. `--all --rematch-only` re-matches without network (red links self-heal to blue as topics get pages).
- **Shared map** (`lib/js/map_view.js`): any page mounts it (theme.LEAFLET_TAGS + `initMapView`); one pin per location (country centroids), click → panel grouped by category / year-sorted, facet chips for group + era filtering. Live on overview + sweep pages.
- `lib/units.py` is the canonical unit registry (40 units) + `SUBCATEGORY_ALIASES` drift map; classify guides via `unit_for_guide()`, never raw subcategory strings.
- **Semantic search** — the page moved to **qbsuite/qb-semantic-search** (Aug 2026; app at `qbsuite.github.io/qb-semantic-search/app/`, dev checkout `../qb-semantic-search`; the root `search.html` is a committed redirect stub). This repo keeps the supply side: `lib/embed/build_search_index.py` builds the R2 IVF-binary index (manifest v3 carries per-row taxonomy/difficulty + set year/name tables; filters prune rows mid-scan) and the sync Worker's `/search` route is the cloud backend (sign-in gated, embeds queries at the edge). `lib/js/clue_search.js` (the shared two-backend engine, used by the reader's clue panel + missed-clues report) is **vendored from qb-semantic-search** — canonical copy in `../qb-semantic-search/app/js/clue_search.js`, synced by `build.py`'s vendor step; its scan is a port of worker.js — keep in lockstep. The taxonomy ordinal contract is `qbmirror.query`'s list order (frozen by qb-mirror's tests) — shared by the index builder, Worker, and the qb-semantic-search app. `tests/semsearch/` is where Worker and engine meet in CI (parity + scan-vs-reference); the page's own tests live in qb-semantic-search.
- **Reader multiplayer rooms** (Multiplayer pill in `reader.html`; server-authoritative since Dec 2026): rooms are named by URL (`reader.html?room=study-hall` joins or starts that room). The game runs on the `los-rooms` Worker (`rooms/worker.mjs` = Worker + `ReaderRoom` Durable Object, one per room name; `rooms/game.mjs` = the pure game: reading clock, latency-equalized buzzing, the vendored checker, scores, the room feed). Nobody hosts. Readers render its state (`lib/js/reader_room.js` — transport, clock sync, `unitAt`, scoring, shared with the server; glue in reader.js "multiplayer rooms"): whoever presses Next sends picks from their own queue (it follows the room's shared settings, `roomPicks`), and each reader reports what the server needs about a question (`roomMetaOf`: units, power mark, answerline) as soon as the announced next one is prefetched, so Next starts reading at once. The room writes NO storage (state rides on socket attachments, gone with the last player) and keeps no timers (clients send `{t:'tick'}` at each deadline). qbreader's layout: its classic control row above the question (Start/Skip/Next, Pause, Chat, Buzz; answer + chat boxes under it), one feed under the question, newest on top — chat (shown live as it's typed), events, live buzz lines, finished-question cards — and a countdown above the players table. A skip voids the question but negs stand. Each player's own buzz becomes a normal LOG row with `room: true`. Deploy: `rooms/README.md` (Worker before site). Tested by `tests/reader_rooms/`; design + measurements `docs/rooms.md`.
- **Reader scope: qbreader category picker + set mode** (Nov 2026): the Categories pill opens qbreader's modal (`renderCatModal` in reader.js; same look as `binaries.html`) — Category / Subcategory / Alternate Subcategory with qbreader semantics, stored as `filters.cats` + the switched-off `filters.subsOff`/`altsOff` (picking a category turns all of it on), plus a Group column: each in-scope unit's overview groups (`groupModel`), "All" until picked, a pick narrowing only its own unit (`rowUnit`/`secPass`). Pre-picker saved scopes (`subs`/`subsubs` picks) convert on load (`migrateOldScope`). The Set pill plays one set over a packet range (`setPick`; difficulty/distribution/drill off): packet order, unplayed-and-unheard first (`setOrder`), a "finished" card once the range is done, then replays. Per-packet result grid (`setMapHtml`) in the picker and on My stats, whose Set/Packet facets + dimensions derive from each LOG row's question id — so every attempt counts toward its set however it was played. Sets are shared room settings (`ROOM_CFG_KEYS`). Tested by `tests/reader_facets/` (scope + set mode), `tests/reader_stats/`, `tests/reader_rooms/`.
- **Reader list mode** (Dec 2026, the List pill next to Set): plays only a pasted list of tossup ids (`listPick`; any text works, `parseListText` pulls every 24-hex id and a first `# Name` line). It overrides category and set, but the Difficulty pill still narrows it, e.g. to college difficulties (`rowInScope` keeps `LIST_ROWS` rows at the picked difficulties; the difficulty chips count the list's own tossups), orders unplayed-first shuffled (`listOrder`), is mutually exclusive with set mode, and saves in prefs as `list`. Lists come from `~/code/anki-guide-backs/cards_to_questions.py`, which traces Anki cards to the mirror's tossups (answerline + clue-sentence overlap). Not a room setting. Tested by `tests/reader_facets/`.
- **Reader score-clue mode** (Aug 2026, ♪ Score in the Sentences-read control): reveals only sentences containing musical notation, hiding other clues behind tappable per-gap pills — the last-n trim generalized to a per-sentence read mask (`readingPlan`/`scoreMask` in reader.js). Detection = the shared `reveal_units.js` note-run logic (`buildUnits` + `slowSpans`), so the revealed sentences are exactly the ones the pacing slows down for; the scope narrows to notation questions via the catalog's per-tossup `notation` bit (`lib/mirror/notation_scan.js`, run by publish.py — needs a mirror republish to go live; the reader falls back to client-side detection on older catalogs). bf/LOG measure: hidden sentences count words, read sentences count units, in original order (exact legacy parity for full/last-n); score LOG rows carry `sent:'score'` + `sg` (giveaway toggle) so missed-clues derivation round-trips. Read-aloud is disabled in this mode. Tested by `tests/reader_score/`.
- **Database pages** (`db/`, Dec 2026; Database in the top bar and a home-page tile, beside Semantic search): qbreader's Database section on our data — search (`db/`), set list, set, packet, tossup, bonus and frequency-list pages at qbreader's URLs and parameters. Static, no server: `lib/render/build_db.py` (run by build.py; `db/` is generated) + `lib/js/db.js`, which reads the R2 data plane — catalog (filters, sort, counts; sets carry `id` + `packet_ids`), per-packet `dbdocs/` files (result cards; set shards for the set page), and the search index + frequency lists that `lib/mirror/db_index.py` stages with every `publish` (`dbindex/`: one shard per word hash, very common words in their own `w` files, docs = catalog rows; `dbfreq/`). Matching in `lib/js/db_engine.js`: whole words, phrases = consecutive words, exact-answer keys; no regex/case-sensitive/substring/stemming (qbreader's server does those) — the search page warns "Search matches whole words only." above the query box. The JS word rules must equal db_index.py's — `tests/db_pages/` (fixture from `make_fixture.py`) checks parity and matches against a brute-force reference. `localStorage['qbdb-data']` points the pages at a local copy of mirror/publish/.
- **Reader missed-clues report** (Missed clues tab in `reader.html`): session-scoped, worst buzz first; each attempt queries the up-to-3 sentences before the last-heard one (late buzzes need to reach back a couple of clues), re-derived from the LOG row alone (`missedQueryFor` in reader.js — bf + the stored `sent` setting, plus `sg` on score-mode rows, recover the buzz unit exactly; nothing extra is stored) and run through clue search. Tested by `tests/missed_clues/`.

## Common commands

```bash
./build.sh                                  # incremental render of everything + validate
./build.sh --force                          # full re-render
python lib/validate.py                     # health check on all analysis JSONs
python lib/queues/topic_queue.py summary    # queue counts by category
python lib/queues/batch_worker.py status    # current batch progress
python post_batch.py                       # after a batch: rebuild index + print agent prompts
python lib/sweep/freq.py UNIT               # frequency table + match status for a unit
python lib/sweep/author.py scaffold UNIT    # prep/refresh overview authoring (re-entrant)
python lib/sweep/author.py assemble UNIT    # sections.txt + intro.txt -> overview.json
python lib/sweep/capture_questions.py UNIT  # capture unit's questions for the page
python lib/render/build_overviews.py        # render overview pages (--force, --unit)
python lib/sweep/build_set.py --list-sets   # find exact qbreader set names
qbmirror sync --db mirror/qbreader.sqlite   # pull new sets from qbreader into the mirror
python lib/mirror/publish.py --upload       # export + upload reader data artifacts to R2
python lib/crossref/relink.py               # re-derive mechanical cross_refs (+ candidates queue)
python lib/crossref/infer.py                # related-topics from question co-mentions (mirror)
python lib/audio/soundbites.py search "..." # find Commons audio for soundbites.json
python lib/embed/embed_corpus.py tossups|bonuses|topics  # (re)embed into mirror/embeddings.sqlite (resumable)
python lib/embed/build_search_index.py      # stage online search index (--eval-only recall check; --upload push to R2)
python tests/golden/run_golden.py           # golden render test (--update to rebless)
node tests/answer_checker/run_tests.js      # reader answer-judging tests
node tests/reader_facets/run_tests.js       # reader scope: category picker, groups, set mode
node tests/reader_audio/run_tests.js        # reader read-aloud: queue restriction + sidecar audio-time->text mapping
python lib/audio/ttsclean.py               # TTS text-cleaning contract self-test (57 cases)
node tests/reader_multibuzz/run_tests.js    # reader multibuzz mode (neg -> resume -> rebuzz; one stats row)
node tests/reader_rooms/run_tests.js        # reader multiplayer rooms (real clients vs the real room DO, no storage)
(cd rooms && npx wrangler dev --port 8811)  # local room server: reader.html?server=http://localhost:8811&room=NAME
node tests/reader_stats/run_tests.js        # reader stats engine (multi-select scope facets + composite breakdown)
node tests/reader_dist/run_tests.js         # reader distribution sampling (nested cat/sub/subtype weight chain)
node tests/semsearch/run_tests.js           # semantic-search filter chain + in-browser engine (Worker-port parity, scan vs naive reference)
node tests/missed_clues/run_tests.js        # missed-clues buzz-sentence derivation (bf round-trip)
node tests/reader_score/run_tests.js        # reader score-clue mode (mask detection, plan geometry, legacy parity, notation_scan parity)
node tests/db_pages/run_tests.js            # database pages: JS word rules = db_index.py, matches vs brute force (fixture: make_fixture.py)
```

## Deferred improvements (roadmap for future sessions)

- **July 2026 audit cleanup — remaining items** (junk removal, cache plumbing, one-shot relocation to `dev/oneshots/`, and nav/search-nav CSS hoisting into `theme.py` are done): (1) unify the answerline normalizers (`sweep/answerlines.normalize` vs `mirror/publish.norm_ans`, both mirroring reader.js `normAns`) and the era-bucket thresholds (`sweep/wikidata.py` / `sweep/answerline_kb.py` / `reader.js`); (2) extract the embedded client JS in `build_index.py` and `render_cards.py` into `lib/js/` files; (3) add a single local test runner wrapping the three suites; (4) consider renaming `lib/questions_store.py` (now just live refs helpers) to stop signaling the retired store.
- **Template consolidation**: the renderers embed large HTML/CSS strings; shared CSS lives in `lib/render/theme.py`. Long-term, move page templates to Jinja2 files.
- **`getCardImages` is triplicated** — `lib/render/render_cards.py` (Python `_synthesize_image_cards`), its embedded JS, and `lib/js/anki_export.js`. Any card-image schema change needs all three.
- **Broaden the golden render test**: `tests/golden/` (run in CI before every deploy) covers stock/cards/questions/overview/sweep/topic_index. Not yet covered: `index.html` (embeds stock.html mtimes — needs date normalization) and the dev dashboards.
- **Wikimedia batching**: `lib/images/` fetches thumbnails one filename at a time; the Commons API accepts pipe-joined `titles=`.
- **In-browser embed recall eval**: the local clue-search mode embeds with the ONNX q8 build of Qwen3-Embedding-0.6B on the WASM backend (cosine ~0.90 / sign agreement ~86% vs the fp16 corpus pipeline; top-10 overlap 9/10 with identical top hit on a spot query, July 2026). **WebGPU is deliberately disabled**: q8 on WebGPU runs with fp16 accumulation and produced completely wrong searches in the field — re-enable only with an in-page parity check (embed a known query, compare against stored reference signs) and try dtype `q4f16`/`fp16` there. Also worth a proper recall sweep (`build_search_index.py --eval-only` with ONNX query vectors).
- ~~Shared question store~~: built July 2026, then **retired later that month** — question text now lives only in the mirror; committed refs (`questions_ref.json`, sweep row ids, unit `{answerline: [{id, part}]}`) resolve at publish time. History: `docs/question_store.md`.
- ~~Full qbreader mirror~~: **done July 2026** — `mirror/qbreader.sqlite` + `lib/mirror/` (importer, sync, local query engine, R2 publisher); fetch.py is mirror-backed, API used only for new-set sync. Site pages fetch question text from R2 at view time. See `docs/mirror.md`.
- ~~Custom question reader~~: **live July 2026** — `reader.html` (`lib/render/build_reader.py` + `lib/js/reader.js`), R2 data plane, OAuth sync (`sync/`).
- **Reader rooms**: server-authoritative since Dec 2026 (no host). Remaining: anti-cheat — every reader still loads the full question text up front (the server never sees it; it trusts each reader's `meta` report), so devtools can read ahead.
- **Map v2**: real `coordinates` metadata — pins currently sit at country centroids (`lib/js/map_view.js`; country click-panel and category/era facets exist). With real coords, add city-level spread and pass `coords` per item (component already supports it).
- **AFA soundbites**: extend the Commons soundbites (done for opera) to Auditory Fine Arts when that unit is authored. First add API pacing to `lib/audio/soundbites.py` searches (mirror `lib/images/` `API_DELAY`) — a curation agent burst got 429-throttled by Wikimedia in July 2026.
- **Score-clue synthesis quality**: the ABC→MP3 synthesizations behind `score_clues` are correct when they faithfully transcribe the specific clued passage, but many currently don't (60 clips; the 60 `[NEEDS_ABC_REVIEW]` validate warnings are related — the 6 v2 Bartók clips are new and unreviewed) — audit/fix the transcriptions. Once trustworthy, they're ALSO worth surfacing on AFA overview pages attached to work entries (they demonstrate the actual clued passage), alongside — not instead of — the Commons famous-excerpt soundbites (`lib/audio/soundbites.py`).
- **Next-button ordering**: currently chronological-by-year within subcategory; science/philosophy concepts have no year. When yearless topics grow, switch to tag-based clustering so related concepts are adjacent.
- **Digest clustering for single-answerline figures**: `clues_digest.txt` groups by answerline, which works for creators (works = answerlines) but degenerates for History figures where every clue shares one answerline — the July 2026 Andrew Jackson pilot had to hand-cluster ~60 flat `[1x]` sentences from clues.txt. Consider a fact-level clustering pass in the digest for such topics.

## Universal Rules

### Analysis Quality
- **No outside knowledge for clue content.** Only describe what the clues say. Outside knowledge is OK for: hyperlinks, identifying referenced works/people for linking, and metadata fields (year, continent, country, tags).
- **Every clue entry must uniquely identify its answer** — a fact shared by many answers ("has five movements", "dates from 1943") is section-description context, not a clue.
- Any work/subtopic mentioned **3+ times** across all clues gets its own section — no exceptions.
- Any work with **specific plot/detail clues** gets its own section regardless of count.
- The `summary` field must be non-empty — a concise paragraph covering key identifiers, most famous works, and distinguishing facts.
- Work descriptions must be **mini-paragraphs**, not one-liners like "His most famous work."
- `comprehensive_summary` must be real prose synthesizing all facts from clues.
- Sentences may contain multiple clues — separate them during analysis.
- Giveaway clues (containing "For 10/ten points") are still clues.

### Metadata
- Reference `categories.md` (project root) for correct category, subcategory, and genre names.
- **"Visual Fine Arts"**, not "Visual Arts."
- `genre` is only set for:
  - Fine Arts > Other Fine Arts: specific type from categories.md (`Architecture`, `Film`, `Photography`, `Dance`, `Jazz`, `Musicals`, `Opera`, `Misc Arts`)
  - Science > Other Science: specific field (`Math`, `Astronomy`, `Computer Science`, `Earth Science`, `Engineering`, `Misc Science`)
  - Social Science: alternate_subcategory (`Psychology`, `Anthropology`, `Economics`, `Linguistics`, `Sociology`, `Other Social Science`)
  - Leave as `""` for all other subcategories.
- `year`: birth year for people, creation/publication year for works, start year for periods. Negative for BCE.
- `year_end` (optional): end year for periods, wars, empires, movements — renders as a timeline span. Omit for people and single works.
- `coordinates` (optional): `[lat, lon]` decimal degrees for Geography and place-anchored topics (buildings, monuments). Outside knowledge OK, like `year`.
- `group` (optional): one clustering value per topic where the category supplement defines a vocabulary — science field ("Organic Chemistry"), mythology tradition ("Greek"), religion ("Buddhism"), philosophy school ("German Idealism").
- `continent`: one of Africa, Asia, Europe, North America, Oceania, South America.
- `country`: country the topic is primarily associated with.
- `tags`: recognized movements/schools/styles only (e.g., `["Surrealism"]`). NOT broad geographic descriptors like "Japanese literature." Don't duplicate the `group` value.

## Key Paths
- `output/{slug}/analysis.json` — per-topic analysis data
- `output/{slug}/cards.json` — the topic's Anki cards (separate file; card agents write ONLY this)
- `output/{slug}/questions_ref.json` — qbreader `_id` refs backing the topic's questions.html
- `mirror/qbreader.sqlite` — full local qbreader mirror (gitignored; all question text; see `docs/mirror.md`)
- `output/{slug}/stock.html` — rendered study page
- `output/topic_index.json` — master index of all topics/works
- `queue/` — all queue JSON files (never `lib/queues/`)
- `categories.md` — valid qbreader category/subcategory names
