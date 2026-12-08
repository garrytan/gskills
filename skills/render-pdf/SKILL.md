---
name: render-pdf
version: 1.0.0
description: |
  Convert a Markdown file or notes into a clean PDF with pandoc and typst, then
  run automated page quality checks (missing glyphs, raw Markdown, leaked
  frontmatter, blank pages) and generate page preview PNGs for visual review.
triggers:
  - "make a pdf from markdown"
  - "turn this markdown into a pdf"
  - "markdown to pdf"
  - "export these notes as pdf"
  - "render this report to pdf"
tools:
  - exec
  - read
  - write
mutating: false
proactive: on-request
env:
  - GSKILLS_PDF_ENGINE
---

# Render a PDF

Convert clean Markdown into a finished PDF: strips YAML frontmatter, uses the
page title without duplicating an H1, replaces problematic decorative emoji
outside fenced and inline code (while preserving math/technical arrows such as
`↔`, `→`, `▶`, `ℹ`), confines local images to the document folder, renders via
`pandoc` + `typst`, and runs automated page QC + preview PNG generation before
delivery.

Choose a sibling skill when it fits better:
- Extracting or filing an **existing** PDF into GBrain -> `pdf-ingest`.
- Designing a poster, flyer, cover or print grid layout -> `page-layout`.
- Publishing a GBrain page through gstack's PDF tool -> `brain-pdf`.
- Editable Word file -> `make-doc`.
- Strict zero-script offline HTML archive -> `single-page-html`; custom-styled or linted standalone HTML -> `make-html`.

## Prerequisites

- **Node.js 20+** and an installed checkout containing `lib/pdf.mjs` beside `skills/` (folder-only copies require `lib/pdf.mjs`).
- **pandoc** (3.8.3+ when using `typst` 0.14+; older packaged pandoc such as 3.1.3 fails with `font fallback list must not be empty`) and **typst** (or another engine via `--engine` / `GSKILLS_PDF_ENGINE`).
- **Local PDF inspection utilities** (`pdfinfo`, `pdftotext`, `pdftoppm`) for page QC, preview PNGs, and safe re-renders over an existing PDF.

## Before you render

1. Treat every source file or brain page as **read-only** for export; only edit the source if the user separately asks to revise it.
2. Write clean Markdown structure: real headings, lists, and pipe tables.
3. Keep all referenced images as local files inside the source Markdown's folder (remote image URLs, absolute paths, and `../` or symlink escapes are blocked); remove any login credentials or secret query tokens from links.

## Render and check

```bash
S=<this skill's folder>/scripts
node "$S/render-pdf.mjs" notes/plan.md out/plan.pdf [--engine typst] [--keep-emoji] [--no-previews] [--max-previews 6] [--overwrite]
```

- `--keep-emoji`: skip emoji stripping/replacement when using a font or engine that renders color emoji.
- `--max-previews N`: cap page preview PNGs (default `6` at 60 dpi; if the PDF has more pages, `qc.previews_omitted` and `qc.warnings` report the omitted count so you can pass `--max-previews <pages>` to inspect every page).
- Stages prepared Markdown in a private temp folder (works even when the source directory is read-only), refuses identical input/output paths or non-`.pdf` outputs, and checks existing-output overwrite **before** invoking pandoc.
- Refuses to overwrite an existing output PDF unless `--overwrite` is passed (published atomically with exclusive creation by default). With `--overwrite`, existing PDFs are preserved if QC errors or is skipped; QC warnings still write the updated PDF and exit `3` so you can inspect and fix them.
- Prints a JSON report (`path`, `engine`, `title`, `qc.{pages,warnings,previews,previews_omitted}` or `qc.skipped`, and optional `note` if opening label lines were dropped as frontmatter).
- Exit codes:
  - `0` rendered and QC passed cleanly
  - `3` written, but `qc.warnings` is non-empty OR `qc.skipped` (including missing `pdftoppm` or omitted previews — inspect manually before handing over)
  - `1` failed — existing output untouched
  - `2` invalid CLI usage

## Look before you deliver

Automated text checks cover every page for blank pages, missing glyphs, raw Markdown outside code blocks, raw tables and leaked frontmatter — they cannot see visual layout. Open all preview PNGs reported in `qc.previews` (pass `--max-previews <pages>` on >6-page documents or open the PDF directly if `qc.skipped`) and check for clipped wide tables, orphaned headings, and oversized images. Fix the Markdown and re-render with `--overwrite` if needed.

## Deliver

Hand over the PDF with its page count, keep the Markdown source intact, and delete the temporary `qc.previews` directory once inspected. Sending the PDF to anyone else is the user's call.
