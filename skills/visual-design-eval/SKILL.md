---
name: visual-design-eval
version: 1.0.0
description: |
  Visual craft review of rendered multi-page documents, PDFs, slide decks,
  print one-pagers, or web pages: render pages to images, grade Swiss
  typographic grid, hierarchy, rhythm, micro-typography, colour restraint,
  texture, craft, and genre integrity A to F with located evidence, and rank
  fixes. Review-only by default; modifies source files only when explicitly
  asked. Not for single social-feed images or quote cards (screenshot-eval),
  prose editing (essay-review), designing from scratch (page-layout), or link
  auditing (report-quality-gate).
triggers:
  - "design review this pdf"
  - "grade the typography"
  - "visual design eval"
  - "design check this deck"
  - "review the visual layout of this web page"
  - "audit the page layout and typography of this report"
tools:
  - exec
  - read
  - write
mutating: false
proactive: event
env:
  - ANTHROPIC_API_KEY
  - GEMINI_API_KEY
  - GSKILLS_BROWSER
  - GSKILLS_MODELS_FILE
  - OPENAI_API_KEY
  - XAI_API_KEY
credentials:
  - provider: google_gemini
    kind: api_key
    scopes:
      - models:invoke
    mutating: false
    offline_capable: false
    via: direct
    env_fallback: GEMINI_API_KEY
  - provider: anthropic
    kind: api_key
    scopes:
      - models:invoke
    mutating: false
    offline_capable: false
    optional: true
    via: direct
    env_fallback: ANTHROPIC_API_KEY
  - provider: openai
    kind: api_key
    scopes:
      - models:invoke
    mutating: false
    offline_capable: false
    optional: true
    via: direct
    env_fallback: OPENAI_API_KEY
  - provider: xai
    kind: api_key
    scopes:
      - models:invoke
    mutating: false
    offline_capable: false
    optional: true
    via: direct
    env_fallback: XAI_API_KEY
---

# Visual design eval

The bar: would a demanding typographic designer trained in the Swiss tradition
pass this? Use it on rendered multi-page or page-like layouts before they go
out: a report or memo PDF, an exported slide deck PDF, a print brochure or
one-pager, or a web page / app UI screen. (Use `screenshot-eval` only for a
single chart, infographic, or quote card headed to a social feed.)

**Prerequisites by mode** (standalone, `brain_mode: none`, no GBrain required;
invoke via `<skill-dir>/scripts/design-eval.mjs`):

| Mode | Required runtime / tools |
|---|---|
| Local images or kept run dir + `--grades` | `Node.js 20.11+` only (zero API keys, zero browser/poppler) |
| PDF input | Poppler utilities (`pdftoppm`, `pdfinfo`, `pdftotext`), or pre-export pages to PNG/JPEG/GIF/WebP |
| HTML file or web URL | Full `gskills` install + Chrome/Chromium/Edge (or `GSKILLS_BROWSER`) |
| Model grading (no `--grades`) | Full `gskills` install + one vision provider key |

Render local `.html` files only when they are trusted (local HTML opens via
`file://` outside Chrome's HTTP guard proxy). Pass `--no-sandbox` **only** for
trusted local HTML in restricted containers — the script refuses `--no-sandbox`
on any `http://` or `https://` URL with
exit `2`. By default, the `vision` role in `config/models.json` uses Google
(`GEMINI_API_KEY`). To use OpenAI, Anthropic, or xAI instead, pass
`--model <roster-id>`, or copy `config/models.json` (keeping `"images": true`
on the vision model and a non-empty `panel` array) into `GSKILLS_MODELS_FILE`.

## 1. Render and grade

```bash
node <skill-dir>/scripts/design-eval.mjs out/annual-report.pdf --goal "annual report for donors, printed and read on screen" --keep out/design-check
```

**Input limits & validation:**
- **PDFs:** rasterized at 100 dpi. Documents up to 10 pages are judged in full;
  longer PDFs sample 8 pages (first, last, densest, and an even spread across
  the full range). PDFs over 60 pages rasterize pages 1–59 plus the true final
  page (verifying the final-page render succeeds), preserving real source page
  numbers in `source_pages_total` and `pages_judged_numbers` — state in your
  report that interior pages beyond 59 were not sampled.
- **Directories / kept run folders:** capped at 10 image pages; `manifest.json`
  entries must resolve inside the run directory.
- **Slide decks & Office docs:** export `.pptx`, `.key`, or `.docx` to PDF
  first — the script rejects non-image files immediately on every path.
- **HTML / web URLs:** captured at `1280x2000` desktop viewport; add
  `--mobile` for an extra `390x1600` phone capture (labeled `desktop 1280x2000`
  and `mobile 390x1600` in the judge prompt). Addresses carrying logins are
  refused, remote PDF URLs must be downloaded first, and real image magic bytes
  are verified before uploading to any vision provider.
- `--keep <folder>` saves renders (and copies standalone image inputs) into a
  fresh `run-` directory inside `<folder>` with a `manifest.json`. Always pair
  `--render-only` with `--keep <folder>` (without `--keep`, remove the printed
  temp folder when done).

**Consent, cost & zero-spend / private path:** Model grading sends up to 10
pages in at most 2 `vision` calls (no automatic retries; multi-batch fixes are
interleaved round-robin across batches). When the user asked for a visual review
of a public document, that is the go-ahead; when running unasked on your own
draft, or whenever the document is private, ask before sending—or render once
and grade the kept run directory locally with zero network upload and zero
re-rendering (blank `--grades ""` is rejected and never falls through to an
upload):

```bash
# Step 1: render pages once and write manifest.json without calling any model
node <skill-dir>/scripts/design-eval.mjs private.pdf --render-only --keep out/design-check
# Step 2: inspect the kept PNGs via read, write mine.json, and score the kept run folder directly
node <skill-dir>/scripts/design-eval.mjs out/design-check/run-<id> --grades mine.json
```

**Self-scoring discipline (`--grades`):** Before writing `mine.json`, you
**must** open and visually inspect every kept PNG via `read`. If your current
model/harness cannot view images, say so plainly and stop rather than guessing
grades. Always label `model: "self"` results transparently as self-scored in
your reply.

`mine.json` shape (all 8 dimensions required; valid grades `A+` through `F`;
**located page evidence is mandatory for every dimension** — omitting evidence
returns `ok: false, verdict: "INCOMPLETE"` and never ships):

```json
{
  "grades": {
    "grid": { "grade": "B+", "evidence": "p1-p4: consistent 12-col margins" },
    "hierarchy": { "grade": "B", "evidence": "p2: clear H1/H2/body step-down" },
    "rhythm": { "grade": "B-", "evidence": "p3: tight gap above subheading" },
    "micro_typography": { "grade": "B", "evidence": "p2: clean rag, proper en-dashes" },
    "color_restraint": { "grade": "A-", "evidence": "single navy accent used sparingly" },
    "texture": { "grade": "B", "evidence": "even grey tone across body columns" },
    "craft": { "grade": "B-", "evidence": "p4: table borders inconsistent" },
    "genre_integrity": { "grade": "B+", "evidence": "fits annual donor report genre" }
  },
  "fixes": [
    "p3: add 14 pt space above H3 subheadings so they bind to following text",
    "p4: switch table to horizontal-only 0.5 pt rules and top-align cells"
  ]
}
```

| Dimension | What a designer looks for |
|---|---|
| `grid` | modular grid you can feel: consistent measure, aligned edges, systematic indents |
| `hierarchy` | clean step-downs between levels, no two competing, restrained signals |
| `rhythm` | modular spacing, more space above headings than below, steady leading |
| `micro_typography` | clean rag, hyphenation, no widows/orphans, proper dashes, tabular figures |
| `color_restraint` | accent colour doing accent work only, disciplined greys |
| `texture` | even type colour when you squint; no visual static |
| `craft` | consistent rules, aligned edges, horizontal-only table rules, headers/footers |
| `genre_integrity` | chosen style executed with grid, rhythm, and restraint |

**Computed verdict & exit codes:** Missing evidence on any dimension ->
`INCOMPLETE` (exit `1`). Any `F` -> `REJECT`. `grid`, `hierarchy`, or `texture`
below `B-`, or any dimension below `C` -> `ITERATE`. Otherwise `SHIP`. Across
batches, each dimension keeps its worst grade. For PDFs, a text scan also lists
`offenders` (star glyphs, dash bullets, duplicated titles). Always prints JSON
on stdout. Exits `0` for `SHIP` (or `--render-only` success), `3` for
`ITERATE`/`REJECT`, `1` on grading/runtime error, `2` on bad CLI flags or
disallowed `--no-sandbox`.

## 2. Fix, then grade again (only when explicitly asked)

This skill is **read-only by default** (`mutating: false`): report the verdict,
grades with located evidence, `offenders`, and ranked fixes first. Modify source
files and run a fix-and-regrade loop **only** when the user explicitly asks you
to fix the layout (preserving the original or writing a copy on user-owned
files). Each re-grade pass costs up to 2 more vision calls unless using
`--grades`.

- Apply only the top 2–3 fixes per pass.
- Re-render using the document's existing export command (or ask for a fresh
  PDF/page-image export), then re-grade the new render. Never call it fixed
  without re-rendering and re-grading.
- Two focused passes usually reach `SHIP`. Stop after three and report what
  remains.

## Offenders worth fixing before grading

- boxed inline-code chips in running text (use a face or subtle colour change)
- dashes as list markers instead of real list marks on an indent
- star glyphs for ratings in tables (use numbers, bars, or dots)
- headings stranded above a table that broke to the next page
- duplicated titles (body heading plus metadata title banner)
- centred multi-line table cells (top-left align instead)
- seven or more columns on a portrait page (split the table or switch to landscape)

## Report

Report the verdict, grades with located evidence, any PDF `offenders`, and
ranked fixes (plus fixes applied between passes if the user authorized edits).
