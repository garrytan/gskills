# Hardening notes: make-doc

- **Scope & boundaries:** Standalone (Node.js >= 20, `pandoc`, and `python3` on `PATH`). Use for editable `.docx` / Google Docs handoffs; use `render-pdf` for fixed print PDFs, `make-html` / `single-page-html` for self-contained web pages, and `page-layout` for grid-designed print pages.
- **Parser & link hygiene:** `scripts/make-doc.mjs` splits Markdown tables with backtick-aware cell parsing, scans the full source (including fenced code blocks) to refuse login URLs and secret query parameters before writing, and confines local image embeds inside the source directory.
- **No-clobber & atomic output:** Refuses to overwrite existing `.docx` files unless `--overwrite` is passed, writes via a temp file with `COPYFILE_EXCL` fallback, and preserves clean exit codes on invalid flags or missing dependencies.
