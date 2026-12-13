---
name: visual-design-eval
version: 1.0.0
description: |
  Judge how a finished PDF, report, slide deck, poster or web page looks, the
  way a demanding typographic designer would: render the pages to images,
  grade grid, hierarchy, rhythm, micro-typography, colour, texture and craft A
  to F with located evidence, rank the fixes, then fix the top few, render
  again and re-grade until it ships. Judges the rendered pages, never the
  source.
triggers:
  - "design review this pdf"
  - "does this look professional"
  - "grade the typography"
  - "visual design eval"
  - "make this deck look designed"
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
  - GSKILLS_TRACES_DIR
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

The bar: would a top typographic designer, trained in the Swiss tradition,
pass this? Run it on anything whose look matters before it goes to anyone: a
report or memo PDF, a deck, a poster, a one-pager, a quote card, a web page.
It grades visual craft only; the writing is a separate check (`essay-review`,
`cross-modal-eval`). For a single image headed to a social feed,
`screenshot-eval` asks the feed's questions instead.

Optional before grading HTML: `node scripts/css-precheck.mjs page.html --json`
checks one local HTML or CSS file without Chrome, keys or other skills. It
does not follow links or give a grade. `needs_render` means untested.
Use `--disable RULE` or `--config thresholds.json` (for example
`{"minFontPx":13}`). See [errors](ERRORS.md) for exit codes.

## 1. Render and grade

```bash
node skills/visual-design-eval/scripts/design-eval.mjs out/annual-report.pdf --goal "annual report for donors, printed and read on screen" --keep out/design-check
```

Inputs: a PDF (rendered at 100 dpi with poppler's `pdftoppm`), an HTML file or
a web address (captured at desktop width with your local Chrome, Chromium or
Edge; add `--mobile` for a phone-width capture too), or page images. A web
address that carries a login is refused, and a PDF on the web must be
downloaded first. A document of up to 10 pages is judged in full; a longer one
by its first and last pages, its densest pages and an even spread, eight in
all. `--keep <folder>` keeps each run's page images in a new `run-` folder
inside it, named in the report, so you can look at them yourself.

The `vision` model in your roster grades each dimension A to F with located
evidence, at most eight pages per call. That sends the page images to the
model's provider and costs a small amount per call. A run is at most ten pages
and two calls, with no retry and no option to raise either. When the user
asked for the review, that is the go-ahead. When you run it unasked on your
own work, ask once before the first paid call, or grade it yourself. If the
document is private (unreleased numbers, personal details, anyone's data), ask
first, or grade it yourself: look at the kept pages, write your grades in the
same shape and pass `--grades mine.json`.

| Dimension | What a designer looks for |
|---|---|
| grid | a modular grid you can feel: consistent measure, aligned edges, indents on a system |
| hierarchy | levels that step down cleanly, no two competing, few signals per level |
| rhythm | modular spacing, more space above a heading than below, steady leading |
| micro_typography | clean rag, hyphenation, no widows or orphans, proper dashes, tabular figures in tables |
| color_restraint | accent colour doing accent work only, one system of marks, greys that earn their place |
| texture | even type colour when you squint; no visual static |
| craft | consistent rules, aligned block edges, horizontal-only table rules, top-aligned cells, a header and footer system |
| genre_integrity | whatever the style, executed with grid, rhythm and restraint |

**The verdict is computed, not taken from the model.** Any F is a REJECT.
Grid, hierarchy or texture below B-, or anything below C, is ITERATE: those
three are what a designer sees in the first two seconds. Otherwise SHIP.
Across several batches each dimension keeps its worst grade. Exit 0 for SHIP,
3 for ITERATE or REJECT, 1 when it could not grade.

For a PDF, a quick text scan also flags known offenders: star-glyph ratings,
dashes used as list markers, a title printed twice.

## 2. Fix, then grade again

- Apply only the top two or three fixes per pass. Changing everything at once
  thrashes.
- Fix the source (the Markdown, the CSS, the template), render again with the
  skill that made it (`render-pdf`, `make-html`), and grade the new render. Never
  call it fixed without re-rendering and re-grading.
- Two focused passes usually reach SHIP. Stop after three and report what is
  left.

## Offenders worth fixing before you even grade

- boxed inline-code chips in running text (use a face or colour change instead)
- dashes as list markers instead of real list marks on an indent
- star glyphs for ratings in tables (use numbers, bars or dots)
- a heading stranded above a table that broke to the next page
- the title printed twice (a heading in the body plus a title option)
- centred multi-line table cells (align to the top-left)
- seven or more columns on a portrait page (split the table or turn the page)

## Report

When the user asked for the review, give the verdict, the grades and the fixes
you made between passes. When you ran it on your own work before delivering,
just fix and deliver, and mention the final verdict in one line.

## Hardening notes

- **Containment and grading guards:** `node <this skill's folder>/scripts/design-eval.mjs <input> [--goal <text>] [--model <role-or-id>] [--keep <folder>] [--mobile] [--no-sandbox] [--render-only] [--grades <file.json>]` restricts `--no-sandbox` strictly to trusted local HTML files (never external URLs), enforces `realpath` containment on manifests and output folders, rejects blocked network requests, caps renders at 10 pages, and validates located evidence entries under `--grades`.
- **Consent and privacy:** Disclose external vision providers before uploading confidential PDFs or UI renders and clean up temporary render folders unless `--keep` was requested.
