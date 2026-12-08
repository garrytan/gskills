# Hardening notes: single-page-html

- **Scope & boundaries:** Standalone (Node.js >= 18 + `pandoc`). Converts Markdown + local assets into one self-contained offline HTML file; use `make-html` for hand-authored HTML pages and `render-pdf` for PDFs.
- **Stock pandoc & offline hygiene:** `scripts/single-html.mjs` strips stock pandoc 3.1.3 legacy IE `html5shiv` CDN conditional comments, scopes CSS `url(...)` checks to `<style>` blocks so prose examples do not false-trigger, cleans up temp files inside `finally`, and rejects residual external URLs.
- **No-clobber & path confinement:** Confines embedded local assets to the source directory, rejects input-equals-output aliasing, and requires `--overwrite` before replacing an existing file.
